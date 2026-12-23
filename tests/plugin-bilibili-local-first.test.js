'use strict';
// Run directly against the source copy. No installed plugin, network, ASR or cloud.
const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');
const fs = require('node:fs');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const originalLoad = Module._load;
let Plugin;
try {
  Module._load = function (name, parent, ...rest) {
    if (name === 'obsidian') return {
      Plugin: class {}, PluginSettingTab: class {}, Modal: class {}, Notice: class {},
      requestUrl: () => { throw Error('Unexpected request'); },
    };
    if (/\.(ps1|py|sh)$/.test(name)) return fs.readFileSync(Module._resolveFilename(name, parent), 'utf8');
    return originalLoad.call(this, name, parent, ...rest);
  };
  Plugin = require('../obsidian-plugin/wechat-inbox-sync/src/main.js');
} finally { Module._load = originalLoad; }

const url = 'https://www.bilibili.com/video/BVlocalTest1';
const media = i => 'https://cdn' + i + '.example.test/audio.m4s?sign=sensitive';
const record = { _id: 'fixture', content: url, type: 'webpage', retryCount: 3, metadata: {} };
const err = (code = 'MEDIA_DOWNLOAD_INTERRUPTED', fields = {}) =>
  Object.assign(new Error(code + ' https://cdn.example.test/?secret=sensitive'), { code, channelsStage: 'download' }, fields);
function setup({ initial = [media(1), media(2)], fresh = [media(3)], fail = () => {}, gate = true, submit, signal, provider = 'off' } = {}) {
  const plugin = new Plugin();
  plugin.settings = Plugin.__test.mergeSettings({ settingsVersion: 2, aiProvider: provider, cloudFallbackEnabled: true });
  const log = { calls: [], refresh: 0, gates: 0, jobs: [], completed: 0 };
  plugin.requestBilibiliResource = async (_, stage, diag, options) => {
    if (stage === 'view-api') return { json: { code: 0, data: { cid: 42 } } };
    if (stage === 'page-fetch' || stage === 'player-api') return { text: '', json: { code: 0, data: {} } };
    assert.ok(['audio-playurl-api', 'audio-playurl-refresh'].includes(stage));
    if (stage === 'audio-playurl-refresh') log.refresh++;
    const values = log.refresh ? fresh : initial;
    const list = typeof values === 'function' ? await values(options) : values;
    return { json: { code: 0, data: { dash: { audio: [{ baseUrl: list[0], backupUrl: list.slice(1) }] } } } };
  };
  plugin.runLocalTranscription = async (address, options) => {
    log.calls.push(address);
    await fail(log.calls.length, options, address);
    log.completed++;
    return { transcription: 'offline transcript' };
  };
  plugin.evaluateCloudFallbackUserGate = async () => {
    log.gates++;
    return typeof gate === 'function' ? gate() : { allowed: gate, code: 'LOCAL_TRANSCRIPTION_MEMBERSHIP_REQUIRED' };
  };
  plugin.submitCloudFallbackJob = async payload => {
    log.jobs.push(payload);
    return submit ? submit(payload) : { status: 'queued', jobId: 'offline' };
  };
  const run = () => plugin.hydrateBilibiliTranscript(record, url, { token: 'fixture' }, '', { signal });
  return { plugin, run, log };
}
const queued = { code: 'CLOUD_FALLBACK_QUEUED' };
test('real configured path exhausts neither cloud nor ASR twice if backup works', async () => {
  const { run, log } = setup({ fail: n => { if (n === 1) throw err(); } });
  const { metadata } = await run();
  assert.equal(metadata.transcription, 'offline transcript');
  assert.deepEqual(log.calls, [media(1), media(2)]);
  assert.equal(log.completed, 1);
  assert.equal(log.gates + log.refresh + log.jobs.length, 0);
  assert.doesNotMatch(JSON.stringify(metadata.mediaResolutionDiagnostic), /sensitive|https?:/);
});

test('refresh once after two different interruptions, no stale replay', async () => {
  const { run, log } = setup({ provider: 'local', initial: [media(1), media(1), media(2), media(4)],
    fresh: [media(1), media(3)], fail: n => { if (n < 3) throw err(n === 1 ? 'ECONNRESET' : 'MEDIA_DOWNLOAD_TIMEOUT'); } });
  const out = await run();
  assert.equal(out.metadata.transcriptionStatus, 'success');
  assert.deepEqual(log.calls, [media(1), media(2), media(3)]);
  assert.equal(log.refresh, 1);
  assert.equal(log.completed, 1);
  assert.equal(log.jobs.length, 0);
});
test('single source: identical refresh permits one clean restart, no loop', async () => {
  const { run, log } = setup({ initial: [media(1)], fresh: [media(1)], fail: () => { throw err(); } });
  await assert.rejects(run(), queued);
  assert.deepEqual(log.calls, [media(1), media(1)]);
  assert.equal(log.refresh, 1);
  assert.equal(log.gates, 1);
  assert.equal(log.jobs.length, 1);
  const job = log.jobs[0];
  assert.equal(job.localError, 'BILIBILI_MEDIA_DOWNLOAD:MEDIA_DOWNLOAD_INTERRUPTED');
  assert.equal(job.sourceUrl, url);
  assert.equal(job.retryCount, 3);
  assert.equal(job.sourceType, 'bilibili_url');
});
test('many sources, 503, one gate and one uncertain submission', async () => {
  const { run, log } = setup({ initial: Array.from({length: 10}, (_, i) => media(i+1)), fresh: [media(11)],
    fail: () => { throw err('HTTP_503', {statusCode: 503, retryable: true}); },
    submit: () => { throw err('ECONNRESET'); } });
  await assert.rejects(run(), {code: 'CLOUD_FALLBACK_SUBMISSION_UNCERTAIN'});
  assert.deepEqual(log.calls, [media(1),media(2),media(11)]);
  assert.equal(log.gates, 1);
  assert.equal(log.jobs.length, 1);
  assert.equal(log.jobs[0].localError, 'BILIBILI_MEDIA_DOWNLOAD:HTTP_503');
});
for (const [code, props] of [
  ['HTTP_429',{status:429}],
  ['MEDIA_TOO_LARGE'], ['PRO_REQUIRED'], ['EACCES'], ['ECONNRESET',{retryable:false}],
  ['LOCAL_COMPONENT_SETUP_REQUIRED',{transcriptionSetupRequired:true}], ['LOCAL_ASR_BUSY',{retryable:true}],
  ['LOCAL_TRANSCRIPTION_MEMBERSHIP_REQUIRED'], ['MEDIA_DOWNLOAD_INVALID'], ['ERR_CERT_AUTHORITY_INVALID'],
]) test('no local retry or cloud on ' + code, async () => {
  const {run, log} = setup({ fail: () => { throw err(code, props); } });
  const out = await run().catch(error => ({ error }));
  if (out.error) assert.equal(out.error.code, code);
  else assert.equal(out.metadata.transcriptionStatus, 'failed');
  assert.equal(log.calls.length, 1);
  assert.equal(log.gates + log.refresh + log.jobs.length, 0);
});
test('cancel during refresh, no work after late resolution', async () => {
  const ctrl = new AbortController();
  let late, refreshSignal;
  const {run, log} = setup({ initial:[media(1)], signal:ctrl.signal, fail: () => {throw err();},
    fresh: options => new Promise(resolve => {late = resolve; refreshSignal = options.signal; queueMicrotask(() => ctrl.abort());}) });
  await assert.rejects(run(), {name:'AbortError'});
  assert.ok(refreshSignal.aborted);
  late([media(2)]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(log.calls.length, 1);
  assert.equal(log.gates + log.jobs.length, 0);
});
test('deadline covers all candidates; no multiplied timeouts', async () => {
  const {run, log} = setup({ fail: (n,options) => {
    options.bilibiliDownloadBudget.deadlineAt = Date.now()-1;
    throw err('MEDIA_DOWNLOAD_TIMEOUT');
  } });
  await assert.rejects(run(), queued);
  assert.equal(log.calls.length, 1);
  assert.equal(log.refresh, 0);
  assert.equal(log.jobs.length, 1);
});
test('access check denies after bounded recovery', async () => {
  const {run,log} = setup({gate:false,fail:()=>{throw err();}});
  const out = await run();
  assert.equal(out.metadata.transcriptionStatus,'failed');
  assert.equal(log.gates,1);
  assert.equal(log.jobs.length,0);
});
test('cancel during gate, no submission', async () => {
  const ctrl = new AbortController();
  const {run,log} = setup({signal:ctrl.signal, gate:()=>{ctrl.abort();return {allowed:true};},fail:()=>{throw err();}});
  await assert.rejects(run(), {name:'AbortError'});
  assert.equal(log.jobs.length,0);
});
test('retryable engine failure does not re-download audio or double-submit', async () => {
  const {run,log} = setup({fail:()=>{throw err('LOCAL_ASR_FAILED',{channelsStage:'transcribe',retryable:true});}});
  await assert.rejects(run(),queued);
  assert.equal(log.calls.length,1);
  assert.equal(log.jobs.length,1);
  assert.equal(log.jobs[0].localError,'BILIBILI_TRANSCRIPTION:LOCAL_ASR_FAILED');
});
test('disabled fallback does not create jobs', async () => {
  const {run,log,plugin} = setup({fail:()=>{throw err();}});
  plugin.settings.cloudFallbackEnabled = false;
  assert.equal((await run()).metadata.transcriptionStatus,'failed');
  assert.equal(log.calls.length,3);
  assert.equal(log.gates + log.jobs.length,0);
});
test('confirmed cloud result returns once, definite quota refusal never retried', async () => {
  for (const allowed of [true,false]) {
    const {run,log} = setup({fail:()=>{throw err();},submit:()=>{
      if (allowed) return { status:'succeeded', transcription:'remote transcript' };
      throw err('FALLBACK_DAILY_LIMIT');
    }});
    const {metadata} = await run();
    assert.equal(metadata.transcriptionStatus, allowed?'success':'failed');
    if (allowed) assert.equal(metadata.transcription,'remote transcript');
    else assert.equal(metadata.mediaResolutionDiagnostic.cloudFallback.code,'FALLBACK_DAILY_LIMIT');
    assert.equal(log.jobs.length,1);
  }
});
test('existing uncertain outbox record does not start an independent run', async () => {
  const {run,log,plugin} = setup();
  plugin.findCloudFallbackSubmission = ()=>({recordSourceFingerprint:'existing'});
  await assert.rejects(run(),{code:'CLOUD_FALLBACK_SUBMISSION_UNCERTAIN'});
  assert.equal(log.calls.length + log.jobs.length,0);
});
test('node response integrity: aborted, short, partial, incomplete and successful chunked and 206', async t => {
  const {plugin} = setup();
  const scenarios = [
    [200,{},'aborted'],[200,{'content-length':'98'},'end'],[206,{'content-range':'bytes 1-4/5'},'end'],
    [200,{},'close'],[200,{},'incomplete'],[200,{},'ok'],[206,{'content-range':'bytes 0-3/4'},'ok'],
  ];
  let current;
  t.mock.method(https,'request',(_url,_options,callback)=>{
    const req = new EventEmitter();
    req.destroy = ()=>{req.destroyed=true;};
    req.end = ()=>queueMicrotask(()=>{
      const [statusCode,headers,event] = current;
      const res = Object.assign(new PassThrough(),{statusCode,headers,complete:event!=='incomplete'});
      callback(res);
      res.write(Buffer.from('mock'));
      if (event==='aborted'||event==='close') res.emit(event);
      res.end();
    });
    return req;
  });
  for (current of scenarios) {
    const request=plugin.downloadArrayBuffer(media(1), {}, {requireFullBilibiliMedia:true,totalTimeoutMs:500});
    if(current[2]==='ok') assert.equal(Buffer.from(await request).toString(),'mock');
    else await assert.rejects(request,{code:'MEDIA_DOWNLOAD_INTERRUPTED'});
  }
});

test('transient playurl request shares the single refresh with media downloads', async () => {
  const {run,log} = setup({
    initial:()=>{throw err('ETIMEDOUT');}, fresh:[media(3),media(4)],
    fail: n=>{if(n===1)throw err('ECONNRESET');},
  });
  const {metadata} = await run();
  assert.equal(metadata.transcriptionStatus,'success');
  assert.deepEqual(log.calls,[media(3),media(4)]);
  assert.equal(log.refresh,1);
  assert.equal(log.jobs.length,0);
});
test('blocked source, playurl or refresh does not authorize a different client', async () => {
  for (const stage of ['view-api','audio-playurl-api','audio-playurl-refresh']) {
    const {plugin,run,log} = setup({initial:[media(1)],fail:()=>{throw err();}});
    const original=plugin.requestBilibiliResource;
    plugin.requestBilibiliResource=async (address,current,...args)=>{
      if(stage===current) throw err('BILIBILI_HTTP_412',{apiCode:-412,status:412});
      return original(address,current,...args);
    };
    assert.equal((await run()).metadata.transcriptionStatus,'failed');
    assert.equal(log.calls.length,stage==='audio-playurl-refresh'?1:0);
    assert.equal(log.gates + log.jobs.length,0);
  }
});
test('late cloud rejection when resuming an earlier intent must not change source', async () => {
  const {plugin,run,log} = setup({submit:()=>{throw err('SOURCE_ATTEMPT_CONFLICT',{retryable:false});}});
  plugin.findCloudFallbackSubmission = ()=>({
    sourceType:'bilibili_url', sourceUrl:url, recordId:record._id, clientRequestId:'same-attempt',
  });
  const {metadata}=await run();
  assert.equal(metadata.transcriptionStatus,'failed');
  assert.equal(log.jobs.length,1);
  assert.equal(log.calls.length + log.gates,0);
  assert.equal(log.jobs[0].clientRequestId,'same-attempt');
});
test('no-speech with explicit evidence after a dropped connection needs no cloud job', async () => {
  const {run,log} = setup({fail:n=>{
    if(n===1) throw err();
    throw err('TRANSCRIPTION_NO_SPEECH',{channelsStage:'transcribe',noSpeechEvidence:'non-speech-markers'});
  }});
  const {metadata}=await run();
  assert.equal(metadata.transcriptionStatus,'no_speech');
  assert.equal(log.calls.length,2);
  assert.equal(log.jobs.length + log.refresh,0);
});
test('empty recognition alone must not manufacture a silent Bilibili result', async () => {
  const {run,log}=setup({fail:()=>{throw err('TRANSCRIPTION_NO_SPEECH',{
    channelsStage:'transcribe',noSpeechEvidence:'empty-transcript-after-success'
  });}});
  await assert.rejects(run(),queued);
  assert.equal(log.jobs.length,1);
  assert.equal(log.gates,1);
});

test('cancelled media attempt stops before backup or cloud', async () => {
  const ctrl = new AbortController();
  const {run,log} = setup({signal:ctrl.signal,fail:()=>{ctrl.abort();throw err();}});
  await assert.rejects(run(),{name:'AbortError'});
  assert.equal(log.calls.length,1);
  assert.equal(log.gates + log.jobs.length + log.refresh,0);
});
test('real local mutex, real downloader, truncated primary never reaches recognition', async t => {
  const {plugin,run,log} = setup();
  const bytes = Buffer.alloc(4096, 1);
  bytes.write('ID3');
  const transfers = [], seen = [];
  const realRequest = plugin.downloadArrayBuffer.bind(plugin);
  const deadlines = [];
  plugin.downloadArrayBuffer = (...args)=>{
    deadlines.push(Date.now()+args[2].totalTimeoutMs);
    assert.equal(args[2].requireFullBilibiliMedia,true);
    return realRequest(...args);
  };
  t.mock.method(https,'request',(address,_opt,callback)=>{
    transfers.push(String(address));
    const req = new EventEmitter();
    req.destroy=()=>{req.destroyed=true;};
    req.end=()=>queueMicrotask(()=>{
      const res=Object.assign(new PassThrough(),{statusCode:200,complete:true,headers:{'content-length':String(bytes.length)}});
      callback(res);
      res.end(transfers.length===1?bytes.subarray(0,256):bytes);
    });
    return req;
  });
  plugin.runLocalTranscription = Plugin.prototype.runLocalTranscription;
  plugin.runLocalTranscriptionCore = async (address,options)=>{
    let file;
    try {
      file=await plugin.downloadMediaToTempFile(address,options);
      assert.ok(fs.readFileSync(file).equals(bytes));
      seen.push(address);
      return 'complete';
    } catch(e) {e.channelsStage='download';throw e;}
    finally {if(file) fs.unlinkSync(file);}
  };
  const {metadata}=await run();
  assert.equal(metadata.transcription,'complete');
  assert.deepEqual(transfers,[media(1),media(2)]);
  assert.deepEqual(seen,[media(2)]);
  assert.ok(Math.abs(deadlines[1]-deadlines[0])<15);
  assert.equal(log.gates+log.jobs.length,0);
  assert.ok(metadata.mediaResolutionDiagnostic.stages.some(s=>s.stage==='media-download'&&!s.ok));
});

test('source abort and lost no-media reply cannot trigger a second request', async () => {
  const aborted = setup({initial:()=>{throw Object.assign(new Error('cancel'),{name:'AbortError'});}});
  await assert.rejects(aborted.run(),{name:'AbortError'});
  assert.equal(aborted.log.jobs.length + aborted.log.refresh,0);
  const lost = setup({initial:[],submit:()=>{throw err('ETIMEDOUT');}});
  await assert.rejects(lost.run(),{code:'CLOUD_FALLBACK_SUBMISSION_UNCERTAIN'});
  assert.equal(lost.log.calls.length,0);
  assert.equal(lost.log.jobs.length,1);
  assert.equal(lost.log.jobs[0].localError,'BILIBILI_SOURCE:NO_MEDIA');
});

test('subtitles finish without download, entitlement prompt or fallback', async () => {
  const {run,log,plugin} = setup();
  plugin.fetchBilibiliSubtitleTextFromUrls = async ()=>({transcription:'offline subtitles'});
  const {metadata} = await run();
  assert.equal(metadata.transcription,'offline subtitles');
  assert.equal(log.calls.length + log.gates + log.jobs.length + log.refresh,0);
});

for (const status of [401,403,412]) test('signed media refreshes once without replay: '+status,async()=>{
  for(const denied of [true,false]){
    const {run,log}=setup({initial:[media(1),media(2)],fresh:[media(3)],fail:n=>{
      if(n===1||denied)throw err('HTTP_'+status,{status});
    }});
    if(denied) await assert.rejects(run(),{code:'CLOUD_FALLBACK_QUEUED'});
    else assert.equal((await run()).metadata.transcriptionStatus,'success');
    assert.deepEqual(log.calls,[media(1),media(3)]);assert.equal(log.refresh,1);
    assert.equal(log.jobs.length,denied?1:0);
    if(denied){assert.equal(log.gates,1);assert.equal(log.jobs[0].sourceUrl,url);}
  }
});
