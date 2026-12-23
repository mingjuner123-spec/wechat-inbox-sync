'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const root = path.join(__dirname, '../obsidian-plugin/wechat-inbox-sync');
for (const extension of ['.ps1', '.sh', '.py']) require.extensions[extension] = (m, file) => { m.exports = fs.readFileSync(file, 'utf8'); };
const load = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'obsidian') return { Plugin: class {}, PluginSettingTab: class {}, Modal: class {}, Notice: class {}, Setting: class {}, requestUrl: async () => { throw Error('network forbidden'); } };
  return load.call(this, request, parent, isMain);
};
const Plugin = require(path.join(root, 'src/main.js'));
Module._load = load;
const { getSyncLifecycleBindingFingerprint } = require(path.join(root, 'src/sync-lifecycle-utils'));
const { sameCloudFallbackDelivery, selectCloudFallbackDelivery, cloudFallbackRecordSourceFingerprint } = require(path.join(root, 'src/cloud-fallback-job-utils'));
const binding = { token: 'FIXTURE-ONLY', label: 'fixture', enabled: true, status: 'bound' };
const fingerprint = getSyncLifecycleBindingFingerprint(binding.token);
const record = { id: 'record-test', type: 'webpage', content: 'https://www.douyin.com/video/123456789', retryCount: 0, metadata: { title: 'fixture', url: 'https://www.douyin.com/video/123456789' } };
const job = (extra = {}) => ({ jobId: 'job-first', recordId: record.id, sourceType: 'douyin_url', sourceUrl: record.content, sourceFingerprint: 'same-media', bindingFingerprint: fingerprint, clientId: 'client-test', recordRetryCount: 0, status: 'succeeded', transcription: 'synthetic transcript', updatedAt: '2026-10-28T01:00:00Z', ...extra });
function plugin(jobs = []) {
  const p = Object.create(Plugin.prototype);
  p.settings = { clientId: 'client-test', bindings: [binding], token: binding.token, cloudFallbackEnabled: true, cloudFallbackJobs: jobs, cloudFallbackSubmissions: [], cloudFallbackAcks: [], pendingSyncLifecycleAttempts: [], completedSyncReceipts: [], locallyQuarantinedRecordIds: [], autoSyncStoppedRecords: [] };
  p.manifest = { version: '1.3.213' };
  p.saveData = async () => {}; p.saveSettings = async value => { p.settings = value; };
  p.getActiveBindings = p.getAutoSyncBindings = () => [binding];
  p.showSyncProgress = p.setTranscriptionStopAvailable = p.ensureSerializedSaveData = () => {};
  p.autoSyncController = null; p.autoSyncDisposed = false; p.backgroundSyncActive = false;
  p.getRecentSyncFailures = () => []; p.updateRecentSyncFailures = async () => {};
  p.getSyncDiagnosticReporter = () => ({ clearRecord: async () => {} });
  p.queueSyncDiagnosticFailure = () => {}; p.getConfiguredLocalAsrInstallRoot = () => '';
  p.findQualityPartialNote = async () => null; p.findExistingRecordNotePath = async () => '';
  p.getRecentXiaohongshuCommentResults = p.getRecentXiaohongshuBrowserResults = () => [];
  p.requestJson = async () => { throw Error('unexpected request'); };
  return p;
}
let count = 0;
async function test(name, run) { await run(); count++; console.log(`PASS ${name}`); }
(async () => {
  await test('queued first candidate stops additional submissions', async () => {
    const p = plugin(); let calls = 0;
    p.runConfiguredTranscription = async () => { calls++; throw Object.assign(Error('queued'), { code: 'CLOUD_FALLBACK_QUEUED', cloudFallbackJob: job({ status: 'queued' }) }); };
    await assert.rejects(p.buildTranscriptRecordFromMedia(record, { url: record.content, platform: '抖音', preparedMedia: true, binding, mediaUrls: ['https://fixture.test/a.mp4', 'https://fixture.test/b.mp4', 'https://fixture.test/c.mp4'] }), { code: 'CLOUD_FALLBACK_QUEUED' });
    assert.equal(calls, 1);
  });
  await test('ordinary candidate failure still tries another candidate', async () => {
    const p = plugin(); let calls = 0;
    p.runConfiguredTranscription = async () => { if (++calls === 1) throw Error('download failed'); return { transcription: 'valid fixture', source: 'local' }; };
    const result = await p.buildTranscriptRecordFromMedia(record, { url: record.content, platform: '抖音', preparedMedia: true, binding, mediaUrls: ['https://fixture.test/a.mp4', 'https://fixture.test/b.mp4'] });
    assert.equal(calls, 2); assert.equal(result.metadata.transcription, 'valid fixture');
  });
  await test('accepted job stores snapshot before returning', async () => {
    const p = plugin(); p.currentProcessingContext = { recordId: record.id, recordSnapshot: record, attemptId: 'attempt-a', leaseUntil: '2099-01-01T00:00:00Z' };
    let body;
    p.requestJson = async (_path, _method, value) => { body = value; return { data: job({ status: 'queued' }) }; };
    const result = await p.submitCloudFallbackJob({ recordId: record.id, sourceType: 'douyin_url', sourceUrl: record.content, binding });
    assert.equal(body.recordRetryCount, 0); assert.equal(body.recordSourceFingerprint, cloudFallbackRecordSourceFingerprint(record)); assert.equal(result.recordSnapshot.id, record.id); assert.equal(result.syncAttemptId, 'attempt-a');
    assert.equal(p.settings.cloudFallbackJobs[0].recordSnapshot.id, record.id);
  });
  await test('submission idempotency persistence failure prevents an untracked create request', async () => {
    const p = plugin(); let requests = 0;
    p.requestJson = async () => { requests++; return { data: job({ status: 'queued' }) }; };
    p.saveData = async () => { throw Error('disk full'); };
    await assert.rejects(p.submitCloudFallbackJob({ recordId: record.id, sourceType: 'douyin_url', sourceUrl: record.content, binding }), /disk full/);
    assert.equal(requests, 0, 'do not create a remote task until its idempotency key is durable locally');
  });
  await test('clearing submission failure after accepted job is still queued', async () => {
    const p = plugin(); let saved = 0;
    p.requestJson = async () => ({ data: job({ status: 'queued' }) });
    p.saveData = async () => { saved++; };
    p.clearCloudFallbackSubmission = async () => { throw Error('second settings write failed'); };
    await assert.rejects(p.submitCloudFallbackJob({ recordId: record.id, sourceType: 'douyin_url', sourceUrl: record.content, binding }), error => error.code === 'CLOUD_FALLBACK_QUEUED' && error.persistenceWarning);
    assert.equal(saved, 2); assert.equal(p.settings.cloudFallbackJobs.length, 1);
  });
  await test('earlier same-media success beats later failure, sharing recovery context', async () => {
    const p = plugin([job(), job({ jobId: 'job-last', status: 'failed', transcription: '', updatedAt: '2026-10-28T02:00:00Z', recordSnapshot: { ...record, metadata: { ...record.metadata, cloudFallbackJobId: 'job-last' } } })]);
    const result = await p.pollCloudFallbackJobs(binding, []);
    assert.equal(result.records.length, 1); assert.equal(result.records[0].metadata.cloudFallbackJobId, 'job-first'); assert.equal(result.records[0].metadata.transcription, 'synthetic transcript');
  });
  await test('different media, generation and account never borrow success', async () => {
    const a = job(), b = job({ jobId: 'last', status: 'failed', transcription: '', sourceFingerprint: 'other-media', updatedAt: '2026-10-29T00:00:00Z' });
    assert.equal(selectCloudFallbackDelivery([a, b], record).jobId, 'last');
    assert.equal(sameCloudFallbackDelivery(a, { ...a, recordRetryCount: 1 }), false);
    assert.equal(sameCloudFallbackDelivery(a, { ...a, clientId: 'other' }), false);
    assert.equal(sameCloudFallbackDelivery(a, { ...a, bindingFingerprint: 'other' }), false);
    const p = plugin([a]); assert.equal((await p.pollCloudFallbackJobs(binding, [{ ...record, retryCount: 1 }])).records[0].metadata.transcription, undefined);
  });
  await test('lost local cache discovers scoped server result and reconstructs record', async () => {
    const p = plugin(); p.requestJson = async (url, method) => {
      assert.equal(url, '/transcriptions/fallback/jobs/recover'); assert.equal(method, 'POST');
      return { data: { jobs: [job({ deliveryKey: 'd'.repeat(64), recordSourceFingerprint: cloudFallbackRecordSourceFingerprint(record), recordSnapshot: record })], nextCursor: '' } };
    };
    const result = await p.pollCloudFallbackJobs(binding, []);
    assert.equal(result.records.length, 1); assert.equal(result.records[0].metadata.transcription, 'synthetic transcript'); assert.equal(p.settings.cloudFallbackJobs.length, 1);
  });
  await test('metadata discovery fetches result body through single-job GET', async () => {
    const p = plugin(), requests = [];
    const discovered = job({ deliveryKey: 'd'.repeat(64), recordSourceFingerprint: cloudFallbackRecordSourceFingerprint(record), recordSnapshot: record, transcription: '' });
    p.requestJson = async (url, method) => { requests.push(method); return url.endsWith('/recover') ? { data: { jobs: [discovered] } } : { data: { ...discovered, transcription: 'single job result' } }; };
    const result = await p.pollCloudFallbackJobs(binding, []);
    assert.deepEqual(requests, ['POST', 'GET']); assert.equal(result.records[0].metadata.transcription, 'single job result');
  });
  await test('result GET outage waits without local retranscription', async () => {
    const p = plugin(); const discovered = job({ deliveryKey: 'd'.repeat(64), recordSourceFingerprint: cloudFallbackRecordSourceFingerprint(record), recordSnapshot: record, transcription: '' });
    p.requestJson = async url => { if (url.endsWith('/recover')) return { data: { jobs: [discovered] } }; throw Error('offline'); };
    const result = await p.pollCloudFallbackJobs(binding, []);
    assert.equal(result.records[0].metadata.cloudFallbackStatus, 'queued'); assert.equal(result.records[0].metadata.transcriptionStatus, 'pending');
  });
  await test('server invalidation removes only same-account cached jobs', async () => {
    const a = job({ deliveryKey: 'd'.repeat(64), recordSnapshot: record }); const other = { ...a, bindingFingerprint: 'another-account' };
    const p = plugin([a, other]); p.requestJson = async () => ({ data: { jobs: [], invalidatedJobIds: [a.jobId] } });
    assert.equal((await p.pollCloudFallbackJobs(binding, [])).records.length, 0);
    assert.equal(p.settings.cloudFallbackJobs.length, 1); assert.equal(p.settings.cloudFallbackJobs[0].bindingFingerprint, 'another-account');
  });
  await test('discovery preserves matching local lease context', async () => {
    const a = job({ deliveryKey: 'd'.repeat(64), recordSourceFingerprint: cloudFallbackRecordSourceFingerprint(record), recordSnapshot: record, syncAttemptId: 'active-attempt', syncLeaseUntil: '2099-01-01T00:00:00Z' });
    const p = plugin([a]); p.requestJson = async () => ({ data: { jobs: [{ ...a, syncAttemptId: undefined, syncLeaseUntil: undefined }] } });
    const result = await p.pollCloudFallbackJobs(binding, []);
    assert.equal(result.records[0].metadata.cloudFallbackSyncAttemptId, 'active-attempt');
  });
  await test('old server discovery unavailable preserves local recovery', async () => {
    const p = plugin([job({ recordSnapshot: record })]);
    p.requestJson = async () => { throw Object.assign(Error('not supported'), { status: 405 }); };
    assert.equal((await p.pollCloudFallbackJobs(binding, [])).records.length, 1);
  });
  await test('discovery pagination advances without unbounded looping', async () => {
    const p = plugin(); const cursors = [];
    p.requestJson = async (_url, _method, body) => { cursors.push(body.cursor); return { data: { jobs: [], nextCursor: cursors.length === 1 ? 'cfb_next' : '' } }; };
    await p.discoverCloudFallbackJobs(binding); assert.deepEqual(cursors, ['', 'cfb_next']);
  });
  function flow(status, { busy = false, local = false, reportFails = false, ackFails = false } = {}) {
    const p = plugin([job({ status, transcription: status === 'succeeded' ? 'synthetic transcript' : '', recordSnapshot: record, syncAttemptId: 'expired-attempt', syncLeaseUntil: '2000-01-01T00:00:00Z' })]);
    const events = [];
    p.findExistingRecordNotePath = async () => local ? 'fixture.md' : '';
    p.requestJson = async url => { if (url.startsWith('/records?')) return { data: [], meta: { syncLifecycleStatus: true } }; throw Error('unsupported'); };
    p.claimSyncRecordProcessing = async () => { events.push('claim'); return busy ? { enabled: true, conflict: true } : { enabled: true, attemptId: 'fresh-attempt', leaseUntil: '2099-01-01T00:00:00Z' }; };
    p.reportSyncRecordFailure = async (_id, attempt, error) => { assert.equal(attempt, 'fresh-attempt'); events.push(`failed:${error.code}`); if (reportFails) throw Error('offline'); };
    p.writeRecord = async () => { events.push('write'); return { recordId: record.id, title: 'fixture', committed: true }; };
    p.reportSyncRecordCompletionBestEffort = async () => { events.push('complete'); return reportFails ? { code: 'COMPLETION_REPORT_FAILED' } : null; };
    p.acknowledgeCloudFallbackJobForRecord = async () => { events.push('ack'); if (ackFails) throw Error('offline'); };
    return { p, events };
  }
  const proof = require(path.join(root, 'src/silence-proof'));
  const strong = (more={}) => ({ deliveryKey: 'd'.repeat(64), recordSourceFingerprint: cloudFallbackRecordSourceFingerprint(record),
    error: proof.outcome('verified-silent-audio').error, retryable: false, ...more });
  await test('scoped no speech claims, writes original link, commits marker, then completes and acknowledges', async () => {
    const { p, events } = flow('no_speech');
    const { hasFallbackDeliveryMarker } = require(path.join(root, 'src/fallback-delivery-marker'));
    Object.assign(p.settings.cloudFallbackJobs[0],strong());
    const files = new Map();
    p.settings = { ...Plugin.__test.mergeSettings({ inboxDir: 'Inbox', noteSaveMode: 'root', aiProvider: 'off' }), ...p.settings };
    p.ensureFolder = async () => {}; p.nextRecordTitle = async () => 'fixture';
    p.saveSourceMediaAttachment = p.enrichRecordMetadataWithAi = async r => r;
    p.appendAdvancedAi = async s => s;
    p.app = { vault: { create: async (f, s) => { assert(!files.has(f)); files.set(f, s); }, getMarkdownFiles: () => [...files.keys()].filter(f => f.endsWith('.md')).map(path => ({ path })), cachedRead: async f => files.get(f.path), adapter: { exists: async f => files.has(f), read: async f => files.get(f), write: async (f, s) => files.set(f, s), remove: async f => files.delete(f) } } };
    let saved;
    p.writeRecord = async (r,...rest) => {
      saved=r;
      const item = await Plugin.prototype.writeRecord.call(p,r,...rest);
      events.push('write');
      return item;
    };
    const result = await p.syncBinding(binding,false);
    assert.deepEqual(events,['claim','write','ack','complete']);
    assert.equal(result.written.length,1);
    assert.equal(saved.metadata.cloudFallbackResultKind,'no_speech');
    const note = files.get(result.written[0].filePath);
    assert.ok(hasFallbackDeliveryMarker(note,saved));
    assert.ok(note.includes(record.content));
    assert.match(note,/未检测到可转写语音/);
    assert.doesNotMatch(note,/转写失败|转写处理中|synthetic transcript/);
    assert.equal(await Plugin.prototype.findExistingRecordNotePath.call(p,saved),result.written[0].filePath);
  });
  await test('no speech cannot displace a scoped result or borrow text across devices',async()=>{
    const silent=job({status:'no_speech',transcription:'',...strong()}), tx=job({...strong(),jobId:'text-job',error:null});
    const anchored={...record,metadata:{...record.metadata,cloudFallbackJobId:silent.jobId}};
    for(const rows of [[silent,tx],[tx,silent]]) assert.equal(selectCloudFallbackDelivery(rows,anchored),tx);
    assert.equal(selectCloudFallbackDelivery([silent,{...tx,clientId:'other'}],anchored),silent);
    assert.equal(selectCloudFallbackDelivery([silent,{...tx,recordRetryCount:1}],anchored),silent);
    assert.equal(selectCloudFallbackDelivery([silent,{...tx,deliveryKey:'a'.repeat(64)}],anchored),silent);
    assert.equal(selectCloudFallbackDelivery([silent,{...tx,transcription:''}],anchored).jobId,tx.jobId);
    const existing={...record,metadata:{...record.metadata,transcription:'kept',transcriptionStatus:'success'}};
    const p=plugin([silent]);
    const got=await p.pollCloudFallbackJobs(binding,[existing]);
    assert.equal(got.records[0].metadata.transcription,'kept');
    assert.equal(got.records[0].metadata.cloudFallbackJobId,undefined);
  });
  for(const [name,invalid] of Object.entries({
    missingProof:{error:null},weak:{error:{...strong().error,stage:'empty-transcript-after-success'}},
    stale:{recordRetryCount:1}, wrongSource:{recordSourceFingerprint:'a'.repeat(64)},
    weakIdentity:{deliveryKey:''}, retryable:{retryable:true},wrongDevice:{clientId:'other'},
  })) await test('unverified no speech cannot commit or ACK '+name,async()=>{
    const {p,events}=flow('no_speech');
    Object.assign(p.settings.cloudFallbackJobs[0],strong(invalid));
    await p.syncBinding(binding,false);
    assert.ok(!events.includes('ack')&&!events.includes('write'));
  });
  await test('completion outage preserves local receipt and committed delivery for replay',async()=>{
    const {p,events}=flow('no_speech',{reportFails:true});
    Object.assign(p.settings.cloudFallbackJobs[0],strong());
    await p.syncBinding(binding,false);
    assert.deepEqual(events,['claim','write','ack','complete']);
    assert.ok(p.findCompletedSyncReceipt(binding,record.id)?.fallbackDeliveryId);
    assert.equal(p.settings.pendingSyncLifecycleAttempts[0].stage,'committed');
  });
  for(const [name,weak] of [['valid',false],['missing evidence',true],['partial count',true]]) await test('X poll '+name,async()=>{
    const base={...record,content:'https://x.com/example/status/123456',metadata:{platform:'X',url:'https://x.com/example/status/123456'}};
    const x=job({...strong(),sourceType:'x_url',status:'no_speech',transcription:'',recordSnapshot:base,
      recordSourceFingerprint:cloudFallbackRecordSourceFingerprint(base),sourceUrl:base.content,
      content:{markdown:'original',imageUrls:[],videoCount:2,noSpeechVideoCount:name==='partial count'?1:2},
      error:name==='missing evidence'?null:proof.outcome('all-x-videos-verified').error});
    const p=plugin([x]);
    const got=(await p.pollCloudFallbackJobs(binding,[base])).records[0];
    const {fallbackDeliveryId}=require(path.join(root,'src/fallback-delivery-marker'));
    assert.equal(Boolean(fallbackDeliveryId(got)),!weak);
    if(!weak)assert.equal(got.metadata.markdown,'original');
  });
  for(const [name,m] of Object.entries({valid:{},missing:{providerRequestId:''},unready:{mediaReady:false},bad:{mediaFormat:'mp4'}}))
    await test('provider controlled media '+name,async()=>{
      const {p,events}=flow('no_speech');
      Object.assign(p.settings.cloudFallbackJobs[0],strong({
        error:proof.providerProof({status:'no_speech',providerNoSpeechCode:'20000003'},'fixture').error,
        providerRequestId:'fixture',mediaReady:true,mediaFormat:'mp3',mediaSize:1000,phase:'asr',backend:'doubao',...m,
      }));
      await p.syncBinding(binding,false);
      assert.equal(events.includes('write'),name==='valid');
      assert.equal(events.includes('ack'),name==='valid');
    });
  await test('long serial batch releases a known finished job before the next slow capture and only once', async () => {
    for (const outcome of ['succeeded','failed','waiting','offline','none']) {
      const {p,events}=flow('succeeded');
      const regular=['one','two','three','four','five'].map(id=>({...record,id}));
      const linked=status=>({...record,metadata:{...record.metadata,cloudFallbackJobId:'job-first',cloudFallbackStatus:status,
        ...(status==='succeeded'?{transcriptionStatus:'success',transcription:'fixture'}:{})}});
      const writes=[];
      let checks=0, now=Date.now();
      const oldNow=Date.now;
      try {
        Date.now=()=>now;
        p.requestJson=async url=>{assert.ok(url.startsWith('/records?'));return {data:regular,meta:{syncLifecycleStatus:true}};};
        p.pollCloudFallbackJobs=async (_binding, rows)=>{
          if (++checks===1) return {records:outcome==='none'?regular:[...regular,linked('queued')],jobs:[]};
          assert.deepEqual(rows.map(r=>r.id),[record.id]);
          if(outcome==='offline')throw Error('offline');
          return {records:[linked(outcome==='waiting'?'queued':outcome)],jobs:[]};
        };
        p.acknowledgeCloudFallbackJobForRecord=async r=>{if(r.metadata.cloudFallbackJobId) events.push('ack');};
        p.writeRecord=async r=>{writes.push(r.id);now+=100000;return {recordId:r.id,title:r.id,committed:true};};
        const result=await p.syncBinding(binding,false);
        const delivered=outcome==='succeeded', remains=['waiting','offline'].includes(outcome);
        assert.equal(checks,outcome==='none'?1:remains?3:2);
        assert.deepEqual(writes,delivered?['one',record.id,'two','three','four','five']:regular.map(r=>r.id));
        assert.equal(result.cloudFallbackPending,remains?1:0);
        assert.equal(result.failed.length,outcome==='failed'?1:0);
        assert.equal(result.written.filter(r=>r.deliveredByFallback).length,delivered?1:0);
        assert.equal(events.filter(e=>e==='ack').length,delivered?1:0);
      } finally {Date.now=oldNow;}
    }
  });
  await test('new delivery always validates with server even during active local lease', async () => {
    const p = plugin(); let body;
    p.reportSyncLifecycleStatus = async (_id, input) => { body = input; return { data: { attemptId: 'server-validated', leaseUntil: '2099-01-01T00:00:00Z' } }; };
    const r = { ...record, metadata: { cloudFallbackJobId: 'cfb_fixture', cloudFallbackDeliveryKey: 'd'.repeat(64), cloudFallbackRecordRetryCount: 0, cloudFallbackSyncAttemptId: 'previous-attempt', cloudFallbackSyncLeaseUntil: '2099-01-01T00:00:00Z' } };
    const result = await p.claimSyncRecordProcessing(record.id, binding, true, r);
    assert.equal(body.fallbackJobId, 'cfb_fixture'); assert.equal(body.resumeAttemptId, 'previous-attempt'); assert.equal(result.attemptId, 'server-validated');
    assert.equal((await p.claimSyncRecordProcessing(record.id, binding, false, r)).conflict, true, 'new protocol cannot bypass fencing if lifecycle unavailable');
  });
  await test('generation conflict after discovery cannot write or mark a new generation failed', async () => {
    const { p, events } = flow('succeeded');
    p.settings.cloudFallbackJobs[0].deliveryKey = 'd'.repeat(64);
    p.claimSyncRecordProcessing = Plugin.prototype.claimSyncRecordProcessing;
    p.reportSyncLifecycleStatus = async () => { events.push('guarded-claim'); throw Object.assign(Error('record busy'), { status: 409, code: 'RECORD_BUSY' }); };
    const result = await p.syncBinding(binding, false);
    assert.equal(result.written.length, 0); assert.equal(result.failed.length, 0); assert.deepEqual(events, ['guarded-claim']);
  });
  for (const status of ['failed', 'needs_action', 'cancelled', 'no_speech']) await test(`terminal ${status} claims valid lease and reports without writing`, async () => {
    const { p, events } = flow(status); const result = await p.syncBinding(binding, false);
    assert.deepEqual(events, ['claim', `failed:CLOUD_FALLBACK_${status.toUpperCase()}`]); assert.equal(result.failed.length, 1); assert.equal(p.settings.pendingSyncLifecycleAttempts.length, 0);
  });
  await test('busy lease preserves terminal result without write or false receipt', async () => {
    const { p, events } = flow('failed', { busy: true }); const result = await p.syncBinding(binding, false);
    assert.deepEqual(events, ['claim']); assert.equal(result.skipped[0].reason, 'record-busy'); assert.equal(p.settings.cloudFallbackJobs.length, 1);
  });
  await test('terminal failure report outage retains pending failure marker', async () => {
    const { p, events } = flow('failed', { reportFails: true }); const result = await p.syncBinding(binding, false);
    assert.equal(result.failed[0].lifecycleReportError.code, 'STATUS_REPORT_FAILED'); assert.equal(p.settings.pendingSyncLifecycleAttempts[0].stage, 'failed'); assert(!events.includes('ack'));
  });
  await test('existing local note takes precedence over cloud failure', async () => {
    const { p, events } = flow('failed', { local: true }); const result = await p.syncBinding(binding, false);
    assert.equal(result.failed.length, 0); assert.deepEqual(events, ['claim', 'complete', 'ack']);
  });
  await test('success writes before ACK and completion, expired lease reclaimed', async () => {
    const { p, events } = flow('succeeded'); const result = await p.syncBinding(binding, false);
    assert.equal(result.written.length, 1); assert.deepEqual(events, ['claim', 'write', 'ack', 'complete']);
  });
  for (const state of ['succeeded','no_speech']) for (const failure of [404, 405, 500]) await test(state+' completion outage replays the original numbered commit without rewriting: ' + failure, async () => {
    const { p, events } = flow(state);
    if(state==='no_speech')Object.assign(p.settings.cloudFallbackJobs[0],strong());

    const attempts = [];
    p.reportSyncRecordCompletionBestEffort = Plugin.prototype.reportSyncRecordCompletionBestEffort;
    p.acknowledgeCloudFallbackJobForRecord = Plugin.prototype.acknowledgeCloudFallbackJobForRecord;
    p.requestJson = async (url, method, body) => {
      if (url === '/transcriptions/fallback/jobs/job-first/ack') {
        events.push('ack');
        return { data: { acknowledged: true } };
      }
      if (url.startsWith('/records?')) return { data: [], meta: { syncLifecycleStatus: true } };
      if (url === '/records/' + record.id + '/synced') {
        attempts.push(body.attemptId);
        events.push('complete');
        if (attempts.length === 1) throw Object.assign(Error('outage'), { status: failure });
        return { data: { status: 'deleted' } };
      }
      throw Error('unsupported');
    };
    const first = await p.syncBinding(binding, false);
    assert.equal(first.written.length, 1);
    assert.equal(first.completionWarnings.length, 1);
    assert.deepEqual(attempts, ['fresh-attempt']);
    assert.equal(p.settings.completedSyncReceipts.length, 1);
    assert.equal(p.settings.pendingSyncLifecycleAttempts[0].stage, 'committed');
    assert.equal(p.settings.pendingSyncLifecycleAttempts[0].attemptId, 'fresh-attempt');
    assert.equal(p.settings.cloudFallbackJobs.length, 0);
    assert.equal(p.settings.cloudFallbackAcks.length, 0);
    const restarted = plugin();
    restarted.settings = JSON.parse(JSON.stringify(p.settings));
    restarted.writeRecord = p.writeRecord;
    restarted.requestJson = p.requestJson;
    const second = await restarted.syncBinding(binding, false);
    assert.equal(second.written.length, 0);
    assert.equal(restarted.settings.pendingSyncLifecycleAttempts.length, 0);
    assert.equal(restarted.settings.completedSyncReceipts.length, 1);
    assert.deepEqual(attempts, ['fresh-attempt', 'fresh-attempt']);
    assert.deepEqual(events, ['claim', 'write', 'ack', 'complete', 'complete']);
    await restarted.replayPendingSyncLifecycleAttempts(binding);
    assert.equal(attempts.length, 2);
  });
  await test('unclaimed legacy completion and missing delete route remain distinct', async () => {
    const p = plugin(), sent = [];
    p.requestJson = async (url, method, body) => {
      if (url.endsWith('/delete')) throw Object.assign(Error('Route not found'), { status: 404 });
      assert.equal(url, '/records/' + record.id + '/synced');
      sent.push(body);
      return { data: { status: 'deleted' } };
    };
    const legacy = await p.claimSyncRecordProcessing(record.id, binding, false);
    assert.equal(legacy.enabled, false);
    await p.reportSyncRecordCompletion(record.id, 'fixture', binding, legacy);
    assert.deepEqual(sent, [{ noteTitle: 'fixture' }]);
    const result = await p.deleteCloudRecord(record.id, binding);
    assert.equal(result.usedLegacyCleanupRoute, true);
    assert.deepEqual(sent[1], {});
    assert.equal(sent.length, 2);
  });
  for (const bad of [undefined, 'invalid']) await test('damaged commit clock expires across restart and waits for a numbered claim: ' + bad, async () => {
    const clock = Date.now, start = clock(), sent = [];
    let now = start, available = false, writes = 0;
    Date.now = () => now;
    try {
      const restart = (settings) => {
        const p = plugin();
        p.settings = JSON.parse(JSON.stringify(settings));
        p.requestJson = async (url, method, body) => {
          if (url.startsWith('/records?')) return { data: [record], meta: { syncLifecycleStatus: true } };
          if (url.endsWith('/status')) {
            if (!available) throw Object.assign(Error('route missing'), { status: 405 });
            return { data: { attemptId: 'next-attempt' } };
          }
          if (url.endsWith('/synced')) {
            sent.push(body.attemptId);
            if (!available) throw Object.assign(Error('outage'), { status: 404 });
            return { data: { status: 'deleted' } };
          }
          throw Error('unsupported');
        };
        p.writeRecord = async () => { writes++; throw Error('unexpected write'); };
        return p;
      };
      const seed = plugin();
      seed.settings.pendingSyncLifecycleAttempts = [{
        bindingFingerprint: fingerprint, recordId: record.id, stage: 'committed',
        attemptId: 'prior-attempt', createdAt: bad, updatedAt: bad,
      }];
      let p = restart(seed.settings), saved;
      p.saveData = async (value) => { saved = JSON.parse(JSON.stringify(value)); };
      await p.syncBinding(binding, false);
      assert.equal(Date.parse(saved.pendingSyncLifecycleAttempts[0].updatedAt), start);
      now += 7 * 24 * 60 * 60 * 1000;
      p = restart(saved);
      await p.syncBinding(binding, false);
      assert.equal(Date.parse(p.settings.pendingSyncLifecycleAttempts[0].updatedAt), start);
      now++;
      p = restart(p.settings);
      const expired = await p.syncBinding(binding, false);
      assert.equal(p.settings.pendingSyncLifecycleAttempts.length, 0);
      assert(expired.skipped.some(item => item.reason === 'numbered-claim-required'));
      assert.deepEqual(sent, ['prior-attempt', 'prior-attempt']);
      p = restart(p.settings);
      available = true;
      await p.syncBinding(binding, false);
      assert.deepEqual(sent, ['prior-attempt', 'prior-attempt', 'next-attempt']);
      assert.equal(writes, 0);
      assert.equal(p.settings.pendingSyncLifecycleAttempts.length, 0);
    } finally {
      Date.now = clock;
    }
  });
  await test('ACK outage cannot turn a committed note into failure', async () => {
    const { p, events } = flow('succeeded', { ackFails: true }); const result = await p.syncBinding(binding, false);
    assert.equal(result.written.length, 1); assert.equal(result.failed.length, 0); assert(events.includes('complete'));
  });
  await test('old record receipt cannot acknowledge an unwritten fallback result', async () => {
    const { p, events } = flow('succeeded');
    await p.rememberCompletedSyncReceipt(binding, { recordId: record.id, noteTitle: 'old attachment only' });
    await p.syncBinding(binding, false);
    assert.deepEqual(events, ['claim', 'write', 'ack', 'complete']);
    assert.match(p.settings.completedSyncReceipts[0].fallbackDeliveryId, /^[a-f0-9]{64}$/);
    events.length = 0;
    p.settings.cloudFallbackJobs[0].jobId = 'different-delivery';
    await p.syncBinding(binding, false);
    assert(events.includes('write'), 'a different job must not borrow the old receipt');
  });
  await test('only the same fallback delivery marker proves local recovery', async () => {
    const { markFallbackDelivery, hasFallbackDeliveryMarker } = require(path.join(root, 'src/fallback-delivery-marker'));
    const p = plugin();
    const r = { ...record, type: 'file', metadata: { cloudFallbackStatus: 'succeeded', cloudFallbackJobId: 'job-new', cloudFallbackDeliveryKey: 'd'.repeat(64) } };
    const old = `---\nid: ${record.id}\n---\n![[audio.mp3]]`;
    let markdown = old;
    p.settings.inboxDir = '';
    p.app = { vault: { getMarkdownFiles: () => [{ path: 'fixture.md' }], cachedRead: async () => markdown, adapter: { exists: async () => true } } };
    assert.equal(await Plugin.prototype.findExistingRecordNotePath.call(p, r), '');
    markdown = markFallbackDelivery(`${old}\n\nComplete synthetic transcript.`, r);
    assert.equal(await Plugin.prototype.findExistingRecordNotePath.call(p, r), 'fixture.md');
    assert.equal(hasFallbackDeliveryMarker(markdown, { ...r, metadata: { ...r.metadata, cloudFallbackDeliveryKey: 'e'.repeat(64) } }), false);
    assert.equal(hasFallbackDeliveryMarker(markdown, { ...r, id: 'other-record' }), false);
    assert.equal(markFallbackDelivery(markdown, r), markdown);
  });
  for (const gateCode of ['DOUYIN_LOGIN_REQUIRED', 'LOCAL_COMPONENT_SETUP_REQUIRED']) await test(`media failure retains ${gateCode} for diagnostics`, async () => {
    const p = plugin();
    p.runConfiguredTranscription = async () => { throw Object.assign(Error('fixture local failure'), { code: 'MEDIA_DOWNLOAD_INTERRUPTED' }); };
    p.evaluateCloudFallbackUserGate = async () => ({ allowed: false, code: gateCode, message: 'fixture gate guidance' });
    const result = await p.buildTranscriptRecordFromMedia(record, { url: record.content, platform: '抖音', preparedMedia: true, binding, mediaUrls: ['https://fixture.test/a.mp4'] });
    assert.equal(result.metadata.mediaResolutionDiagnostic.cloudFallback.code, gateCode);
    assert.equal(result.metadata.mediaResolutionDiagnostic.cloudFallback.stage, 'eligibility');
  });
  await test('uncertain fallback submit stays pending through outer media catch', async () => {
    const p = plugin();
    p.runConfiguredTranscription = async () => { throw Error('fixture local failure'); };
    p.evaluateCloudFallbackUserGate = async () => ({ allowed: true });
    p.submitCloudFallbackJob = async () => { throw Object.assign(Error('fixture uncertain'), { code: 'CLOUD_FALLBACK_SUBMISSION_UNCERTAIN' }); };
    await assert.rejects(p.buildTranscriptRecordFromMedia(record, { url: record.content, platform: '抖音', preparedMedia: true, binding, mediaUrls: ['https://fixture.test/a.mp4'] }), { code: 'CLOUD_FALLBACK_SUBMISSION_UNCERTAIN' });
  });
  for (const status of [0, 503, 403]) await test(`real submit entry retains correct state for HTTP ${status}`, async () => {
    const p = plugin(); const ids = [];
    p.requestJson = async (_url, _method, body) => { ids.push(body.clientRequestId); throw Object.assign(Error('fixture rejected'), { status }); };
    const submit = () => p.submitCloudFallbackJob({ sourceType: 'douyin_url', sourceUrl: record.content, recordId: record.id, binding });
    await assert.rejects(submit(), error => status === 403 ? error.status === 403 : error.code === 'CLOUD_FALLBACK_SUBMISSION_UNCERTAIN');
    assert.equal(p.settings.cloudFallbackSubmissions.length, status === 403 ? 0 : 1);
    if (status !== 403) { await assert.rejects(submit()); assert.equal(ids[0], ids[1]); }
  });
  await test('no media rejection retains the gate reason', async () => {
    const p = plugin();
    p.evaluateCloudFallbackUserGate = async () => ({ allowed: false, code: 'DOUYIN_LOGIN_REQUIRED', message: 'fixture login guidance' });
    const result = await p.buildTranscriptRecordFromMedia(record, { url: record.content, platform: '抖音', binding });
    assert.equal(result.metadata.mediaResolutionDiagnostic.cloudFallback.code, 'DOUYIN_LOGIN_REQUIRED');
  });
  await test('immediate success joins the scoped poll/write/ACK path', async () => {
    const p = plugin();
    p.currentProcessingContext = { recordId: record.id, recordSnapshot: record };
    p.requestJson = async () => ({ data: job({ deliveryKey: 'd'.repeat(64) }) });
    await assert.rejects(p.submitCloudFallbackJob({ sourceType: 'douyin_url', sourceUrl: record.content, recordId: record.id, binding }), { code: 'CLOUD_FALLBACK_QUEUED' });
    assert.equal(p.settings.cloudFallbackJobs[0].status, 'succeeded');
    p.requestJson = async () => { throw Error('unsupported'); };
    const recovered = (await p.pollCloudFallbackJobs(binding, [])).records[0];
    assert.equal(recovered.metadata.cloudFallbackDeliveryKey, 'd'.repeat(64));
    assert.equal(recovered.metadata.cloudFallbackJobId, 'job-first');
  });
  await test('real write commits a delivery marker and restart recovers without audio', async () => {
    const { hasFallbackDeliveryMarker } = require(path.join(root, 'src/fallback-delivery-marker'));
    const p = plugin(); const files = new Map();
    p.settings = { ...Plugin.__test.mergeSettings({ inboxDir: 'Inbox', noteSaveMode: 'root', aiProvider: 'off' }), ...p.settings };
    p.ensureFolder = async () => {}; p.nextRecordTitle = async () => 'fixture';
    p.saveSourceMediaAttachment = p.enrichRecordMetadataWithAi = async r => r;
    p.appendAdvancedAi = async s => s;
    p.app = { vault: { create: async (f, s) => { assert(!files.has(f)); files.set(f, s); }, getMarkdownFiles: () => [...files.keys()].filter(f => f.endsWith('.md')).map(path => ({ path })), cachedRead: async f => files.get(f.path), adapter: { exists: async f => files.has(f), read: async f => files.get(f), write: async (f, s) => files.set(f, s), remove: async f => files.delete(f) } } };
    const r = { ...record, type: 'file', metadata: { title: 'fixture', cloudFallbackJobId: 'new-file-job', cloudFallbackStatus: 'succeeded', cloudFallbackDeliveryKey: 'd'.repeat(64), transcriptionStatus: 'success', transcription: 'This is the complete synthetic transcript.', transcriptionSource: 'cloud-fallback', cloudFallbackRecordRetryCount: 0 } };
    const item = await p.writeRecord(r, new Date().toISOString(), binding, false);
    assert.equal(item.committed, true);
    assert(hasFallbackDeliveryMarker(files.get(item.filePath), r));
    assert.equal(await Plugin.prototype.findExistingRecordNotePath.call(p, r), item.filePath);
    assert.equal([...files.keys()].filter(f => f.endsWith('.tmp')).length, 0);
  });
  for (const outcome of ['transcription','content','no_speech']) await test('X real write preserves original and delivery marker: '+outcome, async () => {
    const { hasFallbackDeliveryMarker } = require(path.join(root, 'src/fallback-delivery-marker'));
    const p = plugin(); const files = new Map();
    p.settings = { ...Plugin.__test.mergeSettings({ inboxDir: 'Inbox', noteSaveMode: 'root', aiProvider: 'off' }), ...p.settings };
    p.ensureFolder = async () => {}; p.nextRecordTitle = async () => 'fixture';
    p.saveSourceMediaAttachment = p.enrichRecordMetadataWithAi = async r => r;
    p.appendAdvancedAi = async s => s;
    p.app = { vault: { create: async (f, s) => { assert(!files.has(f)); files.set(f, s); }, getMarkdownFiles: () => [...files.keys()].filter(f => f.endsWith('.md')).map(path => ({ path })), cachedRead: async f => files.get(f.path), adapter: { exists: async f => files.has(f), read: async f => files.get(f), write: async (f, s) => files.set(f, s), remove: async f => files.delete(f) } } };
    const r = { ...record, type: 'webpage', content:'https://x.com/example/status/123456', metadata: { title: 'fixture', platform:'X', markdown:'## 正文\n\n原帖文字和图片\n\n'+(outcome==='transcription'?'完整转写':'原文已保存'), cloudFallbackJobId:'x-job', ...(outcome==='no_speech'?{cloudFallbackError:proof.outcome('all-x-videos-verified').error}:{}), cloudFallbackStatus:outcome==='no_speech'?'no_speech':'succeeded', cloudFallbackResultKind:outcome, cloudFallbackDeliveryKey:'d'.repeat(64), transcriptionStatus:outcome==='no_speech'?'no_speech':outcome==='transcription'?'success':undefined, conversionStatus:outcome==='no_speech'?'no_speech':'success', noSpeechEvidence:outcome==='no_speech'?'cloud-confirmed-no-speech':undefined, transcription:outcome==='transcription'?'完整转写':'', transcriptionSource:'cloud-fallback',cloudFallbackRecordRetryCount:0 } };
    r.metadata.url = r.content;
    r.metadata.markdown += '\n\nThis is the saved original.';
    let translations = 0;
    p.requestJson=async (path,verb,payload)=>{
      assert.equal(path,'/x/translate');translations++;
      return {data:{translations:payload.items.map(item=>({id:item.id,text:'这是保存的原文。'}))}};
    };
    p.hydrateXArticle = async value => value;
    const item = await p.writeRecord(r, new Date().toISOString(), binding, false);
    assert.equal(item.committed, true);
    assert.match(files.get(item.filePath),/原帖文字和图片/);
    assert.match(files.get(item.filePath),/这是保存的原文。\n\n> This is the saved original\./);
    assert.equal(translations,1);
    if(outcome==='transcription')assert.match(files.get(item.filePath),/完整转写/);
    assert(hasFallbackDeliveryMarker(files.get(item.filePath), r));
    assert.equal(await Plugin.prototype.findExistingRecordNotePath.call(p, r), item.filePath);
    assert.equal([...files.keys()].filter(f => f.endsWith('.tmp')).length, 0);
  });
  for (const submitCode of ['CLOUD_FALLBACK_SUBMISSION_UNCERTAIN', 'FIXTURE_REJECTED']) await test(`real Douyin graphic hydrate never masks ${submitCode} as saved content`, async () => {
    const p = plugin(); p.checkDouyinLogin = async () => true;
    p.evaluateCloudFallbackUserGate = async () => ({ allowed: true });
    p.submitCloudFallbackJob = async () => { throw Object.assign(Error('fixture rejected'), { code: submitCode }); };
    const url = 'https://www.douyin.com/note/1234567890123456';
    const promise = p.hydrateWebpageMarkdown({ ...record, content: url, metadata: { url } }, 'Inbox', '2026-11-13', 'fixture', binding);
    if (submitCode === 'CLOUD_FALLBACK_SUBMISSION_UNCERTAIN') await assert.rejects(promise, { code: submitCode });
    else {
      await assert.rejects(promise, error => error.code === 'DOUYIN_NOTE_TRANSCRIPTION_UNSUPPORTED' && error.diagnostic.cloudFallback.code === 'CLOUD_FALLBACK_SUBMIT_FAILED');
    }
  });

  for (const initial of ['empty','throw']) await test('operator WeChat continues browser after '+initial, async () => {
    const p=plugin();let calls=0;
    p.downloadWebpageHtmlViaNode=async()=>{if(initial==='throw')throw Object.assign(Error('fixture'),{code:'ECONNRESET'});return '';};
    p.renderWechatArticleWithElectron=async()=>{calls++;return {markdown:'Synthetic recovered article',title:'fixture'};};
    const result=await p.acquireOperatorWechatArticleContent('https://mp.weixin.qq.com/s/fixture');
    assert.equal(result.content.markdown,'Synthetic recovered article');assert.equal(calls,1);
  });
  await test('operator WeChat preserves bounded failures, captcha and cancellation',async()=>{
    const p=plugin();p.downloadWebpageHtmlViaNode=async()=>{throw Object.assign(Error('private url never returned'),{code:'ECONNRESET'});};
    p.renderWechatArticleWithElectron=async()=>{throw Object.assign(Error('private browser data'),{wechatArticleDiagnostic:{verificationMarker:true}});};
    await assert.rejects(p.acquireOperatorWechatArticleContent('https://mp.weixin.qq.com/s/fixture'),e=>e.code==='OPERATOR_WECHAT_ARTICLE_CAPTCHA'&&e.nodeFailure==='request_failed'&&e.browserFailure==='captcha'&&!JSON.stringify(e).includes('private'));
    for(const diagnostic of [{captchaRedirect:true},{finalPageKind:'captcha'}]) {p.renderWechatArticleWithElectron=async()=>{throw Object.assign(Error('private'),{wechatArticleDiagnostic:diagnostic});}; await assert.rejects(p.acquireOperatorWechatArticleContent('https://mp.weixin.qq.com/s/fixture'),{code:'OPERATOR_WECHAT_ARTICLE_CAPTCHA',browserFailure:'captcha'});}
    let renders=0;p.downloadWebpageHtmlViaNode=async()=>{throw Object.assign(Error('stop'),{name:'AbortError'});};p.renderWechatArticleWithElectron=async()=>{renders++;};
    await assert.rejects(p.acquireOperatorWechatArticleContent('https://mp.weixin.qq.com/s/fixture'),{name:'AbortError'});assert.equal(renders,0);
    await assert.rejects(p.acquireOperatorWechatArticleContent('https://evil.example/s/fixture'),{code:'OPERATOR_MEDIA_SOURCE_INVALID'});
  });
  await test('same audio upload has bounded recovery and completion-only retry',async()=>{
    const {recoverMediaUpload}=require('../obsidian-plugin/wechat-inbox-sync/src/operator-recovery');
    let now=0,uploads=0,completes=0,renewals=0;const budgets=[];
    const result=await recoverMediaUpload({expiresAt:new Date(900000).toISOString(),clock:()=>now,renew:async()=>{renewals++;},upload:async budget=>{budgets.push(budget);if(++uploads===1){now=480001;throw Object.assign(Error('fixture'),{code:'CLOUD_MEDIA_UPLOAD_TIMEOUT'});}},complete:async()=>{if(++completes===1)throw Object.assign(Error('lost response'),{code:'OPERATOR_NODE_REQUEST_TIMEOUT'});return 'done';}});
    assert.equal(result,'done');assert.deepEqual(budgets,[480000,389999]);assert.equal(uploads,2);assert.equal(completes,2);assert.equal(renewals,3);
    for(const statusCode of [401,403,409]){let n=0;await assert.rejects(recoverMediaUpload({upload:async()=>{n++;throw Object.assign(Error('denied'),{code:'CLOUD_MEDIA_UPLOAD_FAILED',statusCode});},complete:async()=>{throw Error('must not complete');}}));assert.equal(n,1);}
    let n=0;await assert.rejects(recoverMediaUpload({expiresAt:new Date(900000).toISOString(),clock:()=>0,renew:async()=>{throw Object.assign(Error('lease'),{code:'LEASE_LOST'});},upload:async()=>{n++;}}),{code:'LEASE_LOST'});assert.equal(n,0);
    const controller=new AbortController();controller.abort();await assert.rejects(recoverMediaUpload({signal:controller.signal,upload:async()=>{throw Error('must not run');}}),{name:'AbortError'});
    await assert.rejects(recoverMediaUpload({expiresAt:new Date(20000).toISOString(),clock:()=>0,upload:async()=>{throw Error('must not run');}}),{code:'CLOUD_MEDIA_UPLOAD_WINDOW_EXPIRED'});
    n=0;await assert.rejects(recoverMediaUpload({expiresAt:new Date(900000).toISOString(),clock:()=>0,upload:async()=>{n++;throw Object.assign(Error('fixture'),{code:'CLOUD_MEDIA_UPLOAD_TIMEOUT'});}}),{uploadAttempts:2});assert.equal(n,2);
  });
  await test('terminal fallback detail survives safe report and cannot relabel cancellation',async()=>{
    const {sanitizeFallbackDecision}=require('../obsidian-plugin/wechat-inbox-sync/src/fallback-decision');
    const {selectFailureDetail}=require('../obsidian-plugin/wechat-inbox-sync/src/failure-reason-utils');
    const cloudFallback=sanitizeFallbackDecision({status:'failed',code:'OPERATOR_WECHAT_ARTICLE_EMPTY',stage:'acquiring',secret:'never'});
    assert.deepEqual(cloudFallback,{status:'failed',code:'OPERATOR_WECHAT_ARTICLE_EMPTY',stage:'acquiring'});
    assert.equal(selectFailureDetail({code:'CLOUD_FALLBACK_FAILED',diagnostic:{cloudFallback}}),'OPERATOR_WECHAT_ARTICLE_EMPTY');
    assert.notEqual(selectFailureDetail({code:'CLOUD_FALLBACK_CANCELLED',diagnostic:{cloudFallback}}),'OPERATOR_WECHAT_ARTICLE_EMPTY');
    assert.equal(sanitizeFallbackDecision({status:'failed',code:'private text',stage:'path'}),null);
    const expired = sanitizeFallbackDecision({status:'failed',code:'CLOUD_FALLBACK_EXPIRED',stage:'acquiring'});
    assert.deepEqual(expired,{status:'failed',code:'CLOUD_FALLBACK_EXPIRED',stage:'acquiring'});
    assert.equal(selectFailureDetail({code:'CLOUD_FALLBACK_FAILED',diagnostic:{cloudFallback:expired}}),'CLOUD_FALLBACK_EXPIRED');
    const retired = sanitizeFallbackDecision({status:'failed',code:'CLOUD_FALLBACK_DISPATCH_RETIRED',stage:'unknown'});
    assert.deepEqual(retired,{status:'failed',code:'CLOUD_FALLBACK_DISPATCH_RETIRED',stage:'unknown'});
  });


  await test('worker upload integration reuses file/hash/upload identity and cleans once', async()=>{
    const source=fs.readFileSync(require('path').join(root,'src/main.js'),'utf8');let from=source.indexOf('  async uploadWorkerMediaForJob('),to=source.indexOf('\n  isOperatorLocalAsrAvailable(',from);
    const method=source.slice(from,to);const removed=[];let hashes=0,transcodes=0,prepares=0,uploads=0,completes=0;const used=[];
    const X=new Function('require','process','fs','hashFileSha256','uploadMultipartFile','getOperatorMediaNodeModule','throwIfAborted','isControlledCloudFallbackFileId','MAX_CLOUD_FALLBACK_MEDIA_BYTES','OPERATOR_NODE_TOKEN_ENV','OPERATOR_NODE_ID_ENV','OPERATOR_NODE_API_BASE_ENV','OPERATOR_NODE_ENABLED_ENV','recoverMediaUpload','return class X {'+method+'}')(name=>require(require('path').join(root,'src',name)),{env:{}},{existsSync:()=>true,unlinkSync:p=>removed.push(p)},async p=>{hashes++;return{size:4,sha256:'a'.repeat(64)};},async(url,fields,p,opts)=>{used.push(p);if(++uploads===1)throw Object.assign(Error('reset'),{code:'CLOUD_MEDIA_UPLOAD_FAILED',cause:{code:'ECONNRESET'}});},()=>({WORKER_PROTOCOL_VERSION:1}),()=>{},x=>x==='cloud://fixture/audio',1e8,'TOKEN','ID','API','ENABLED',require('../obsidian-plugin/wechat-inbox-sync/src/operator-recovery').recoverMediaUpload);
    const p=new X();p.settings={};p.transcodeCloudFallbackMediaToMp3=async()=>{transcodes++;return {path:'synthetic-owned.mp3',owned:true};};
    const result=await p.uploadWorkerMediaForJob('synthetic-input', {jobId:'job',attemptId:'attempt',fencingVersion:3,leaseToken:'fixture'}, {workerConfig:{enabled:true,workerToken:'fixture',workerId:'worker',apiBase:'https://fixture.invalid'},beforeComplete:async()=>{},request:async(route,body)=>{assert.equal(body.attemptId,'attempt');if(route.endsWith('/prepare')){prepares++;return {uploadId:'same-upload',uploadUrl:'https://fixture.invalid/upload',expiresAt:new Date(Date.now()+900000).toISOString()};}completes++;assert.equal(body.uploadId,'same-upload');if(completes===1)throw Object.assign(Error('response lost'),{code:'OPERATOR_NODE_REQUEST_TIMEOUT'});return {fileID:'cloud://fixture/audio'};}});
    assert.equal(result.uploadId,'same-upload');assert.deepEqual([transcodes,hashes,prepares,uploads,completes],[1,1,1,2,2]);assert.deepEqual(used,['synthetic-owned.mp3','synthetic-owned.mp3']);assert.deepEqual(removed,['synthetic-owned.mp3']);
  });

  await test('article transport diagnostics keep machine reasons without private text',async()=>{
    const {captureArticleTransportFailure,sanitizeArticleTransportDiagnostic}=require('../obsidian-plugin/wechat-inbox-sync/src/article-transport-diagnostic');
    const p=plugin();
    p.downloadWebpageHtmlViaNode=async()=>{throw Object.assign(Error('private source https://fixture.invalid/?secret=test'),{code:'ECONNRESET'});};
    p.renderWechatArticleWithElectron=async()=>{throw Error('HTTP 403: private page fragment');};
    let failure;try { await p.acquireOperatorWechatArticleContent('https://mp.weixin.qq.com/s/fixture'); } catch(e) {failure=e;}
    assert.equal(failure.code,'OPERATOR_WECHAT_ARTICLE_EMPTY');
    assert.deepEqual(failure.articleTransportDiagnostic,{node:{code:'ECONNRESET'},browser:{httpStatus:403}});
    assert.deepEqual(captureArticleTransportFailure(Error('net::ERR_CONNECTION_RESET https://fixture.invalid/private')),{code:'ERR_CONNECTION_RESET'});
    assert.deepEqual(captureArticleTransportFailure({cause:{code:'ETIMEDOUT'}}),{code:'ETIMEDOUT'});
    assert.deepEqual(sanitizeArticleTransportDiagnostic({node:{code:'PRIVATE-TOKEN',httpStatus:'403',message:'secret'},browser:{httpStatus:700},other:'secret'}),null);
    assert.equal(JSON.stringify(failure.articleTransportDiagnostic).includes('private'),false);
    const node=require('../obsidian-plugin/wechat-inbox-sync/src/operator-media-node');
    assert.deepEqual(node.redactError(failure).articleTransportDiagnostic,failure.articleTransportDiagnostic);
  });
  await test('Toutiao preserves sanitized node and browser errors through the worker envelope', async () => {
    const p = plugin();
    const url = 'https://www.toutiao.com/article/7490000000000000000/';
    const { redactError } = require('../obsidian-plugin/wechat-inbox-sync/src/operator-media-node');
    p.downloadWebpageHtmlViaNode = async () => { throw Object.assign(Error('private'), {code: 'ECONNRESET'}); };
    await assert.rejects(p.acquireOperatorToutiaoArticleContent(url), error => {
      assert.equal(error.code, 'OPERATOR_TOUTIAO_FETCH_FAILED');
      const safe = redactError(error);
      assert.deepEqual(safe.articleTransportDiagnostic, { browser:{code:'BROWSER_UNAVAILABLE'}, node:{code:'ECONNRESET'} });
      assert.ok(!JSON.stringify(safe).includes('private'));
      return true;
    });
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(p.acquireOperatorToutiaoArticleContent(url, {signal:abort.signal}), {name:'AbortError'});
  });
  console.log(`plugin fallback delivery: ${count} behavioral cases passed`);
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
