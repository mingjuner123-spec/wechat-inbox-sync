'use strict';
// Standalone, no account, vault, network, or real delivery. The test invokes
// the compiled plugin from the same checkout as this file.
const assert = require('node:assert/strict');
const Module = require('node:module');
const {performance} = require('node:perf_hooks');
const {createCloudCostPollGate} = require('../obsidian-plugin/wechat-inbox-sync/src/cloud-cost-poll-policy');
const {getSyncLifecycleBindingFingerprint: fp} = require('../obsidian-plugin/wechat-inbox-sync/src/sync-lifecycle-utils');
const baseline = process.env.COST_1215_CONTROL === '1';
const deny = () => {throw Error('network disabled');};
const original = Module._load;
const originalConnect = require('node:net').Socket.prototype.connect;
let Plugin;
try {
  Module._load = function (id, ...args) {
    if (id === 'obsidian') return {
      Plugin:class{}, Modal:class{}, PluginSettingTab:class{}, Setting:class{},
      Notice:class{ hide(){} setMessage(){} }, requestUrl:deny,
    };
    return original.call(this,id,...args);
  };
  Plugin = require('../obsidian-plugin/wechat-inbox-sync/main');
} finally { Module._load=original; }
const tokens=['AAA-AAA','BBB-BBB','CCC-CCC'];
const fakeStart = Date.parse('2026-12-15T02:00:00Z');
const asBinding=token=>({token,enabled:true,status:'bound'});
async function setup(n=3,owners=[0]) {
  const p=Object.create(Plugin.prototype);
  const bindings=tokens.slice(0,n).map(asBinding);
  const m={pull:Array(n).fill(0),recover:Array(n).fill(0),saved:0,ack:0,events:[],clock:fakeStart,
    elapsed:0,submit:0,rows:[],fault:null,queue:[],unexpected:[],blockMs:0};
  p.settings=Plugin.__test.mergeSettings({bindings,token:tokens[0],clientId:'fixture-device',cloudFallbackEnabled:true});
  p.app={vault:{}};
  p.writeSettingsGuard=p.showSyncProgress=p.clearSyncProgressNotice=()=>{};
  p.saveData=async()=>{};
  p.getConfiguredLocalAsrInstallRoot=()=>'';
  p.getRecentXiaohongshuCommentResults=p.getRecentXiaohongshuBrowserResults=()=>[];
  p.findExistingRecordNotePath=async()=>'';
  p.cloudCostPollGate=createCloudCostPollGate({clock:()=>m.clock});
  p.requestJson=async(route,method,body,binding)=>{
    const i=tokens.indexOf(binding.token);
    if(route==='/transcriptions/fallback/jobs' && method==='POST'){
      m.submit++;throw Object.assign(Error('synthetic uncertain'),{status:503});
    }
    if(m.blockMs) await new Promise(resolve=>setTimeout(resolve,m.blockMs));
    m.elapsed+=40;
    if(route==='/records?status=pending' && method==='GET'){
      m.pull[i]++;
      if(i===n-1&&m.rows.length)m.events.push(['found',m.elapsed]);
      return {success:true,data:i===n-1?m.rows:[],meta:{}};
    }
    if(route.endsWith('/recover')&&method==='POST'&&body.recoveryPolicy==='active-v1'){
      m.recover[i]++;
      if(m.fault===i)throw Error('synthetic offline');
      const next=m.queue.length&&i===n-1?m.queue.shift():'';
      return {success:true,data:{jobs:[],invalidatedJobIds:[],nextCursor:next,recoveryPolicy:'active-v1'}};
    }
    m.unexpected.push(method);
    throw Error('unexpected request');
  };
  p.writeRecord=async record=>{
    m.saved++;m.events.push(['write',m.elapsed]);return {recordId:record._id,title:'test',committed:true};
  };
  p.reportSyncRecordCompletion=async id=>{
    assert.equal(id,'synthetic-new');m.rows=[];m.ack++;m.events.push(['ack',m.elapsed]);
  };
  for(const i of owners){
    await assert.rejects(p.submitCloudFallbackJob({
      sourceType:'douyin_url',sourceUrl:'https://www.douyin.com/video/123456789',
      recordId:'pending-'+i,binding:bindings[i],
    }),{code:'CLOUD_FALLBACK_SUBMISSION_UNCERTAIN'});
  }
  assert.equal(p.settings.cloudFallbackSubmissions.length,owners.length);
  const run=async(manual=false)=>{
    const result=await p.syncInbox(manual,{automatic:!manual});
    assert.equal(result.pollFailed,false);
    assert.deepEqual(m.unexpected,[]);
    m.clock+=60000;
  };
  return {p,m,bindings,run};
}
async function measure(n,owner) {
  const {p,m,run}=await setup(n,owner===null?[]:[owner]);
  const pending=JSON.stringify(p.settings.cloudFallbackSubmissions);
  const rounds=60;
  for(let i=0;i<rounds;i++) await run();
  assert.deepEqual(m.pull,Array(n).fill(rounds));
  const wanted=m.pull.map((_,i)=>owner!==null&&(baseline||i<=owner)?rounds:1);
  assert.deepEqual(m.recover,wanted);
  assert.equal(JSON.stringify(p.settings.cloudFallbackSubmissions),pending);
  assert.equal(m.submit,owner===null?0:1);
  return {n,owner,rounds,pull:m.pull,recovery:m.recover,modeledNetworkMs:m.elapsed};
}
async function delivery(){
  const {m,run}=await setup();
  await run();
  m.elapsed=0;
  m.rows=[{_id:'synthetic-new',type:'text',content:'test',metadata:{}}];
  await run();
  assert.deepEqual(m.pull,[2,2,2]);
  assert.equal(m.saved,1);assert.equal(m.ack,1);
  assert.deepEqual(m.events.map(e=>e[0]),['found','write','ack']);
  const samples=[];
  m.blockMs=4;
  for(let i=0;i<11;i++){const t=performance.now();await run();samples.push(performance.now()-t);}
  return {modeled40ms:m.events,local4msMedian:+samples.sort((a,b)=>a-b)[5].toFixed(2),saved:m.saved,ack:m.ack};
}
async function safeguards(){
  const {m,p,run}=await setup();
  await run();
  assert.deepEqual(m.recover,[1,1,1]);
  await run(true);
  assert.deepEqual(m.recover,[2,2,2]);
  m.clock=Date.parse('2026-12-15T16:00:00Z');await run();
  assert.deepEqual(m.recover,[3,3,3]);
  m.clock=fakeStart;await run();
  assert.deepEqual(m.recover,[4,4,4]);
  const multi=await setup(3,[0,2]);
  await multi.run();await multi.run();
  assert.deepEqual(multi.m.recover,[2,2,2]);
  const ordered=await setup(3,[0,1]);await ordered.run();await ordered.run();
  assert.deepEqual(ordered.m.recover,[2,2,baseline?2:1]);
  for(const mode of ['unscoped','different-device','unknown-owner','disabled-owner','malformed','mixed','current']){
    const f=await setup();await f.run();
    const v=f.p.settings.cloudFallbackSubmissions[0];
    if(mode==='unscoped')delete v.bindingFingerprint;
    if(mode==='different-device')v.clientId='former';
    if(mode==='unknown-owner')v.bindingFingerprint=fp('unknown');
    if(mode==='disabled-owner')f.p.settings.bindings[0].enabled=false;
    if(mode==='malformed')delete v.recordId;
    if(mode==='mixed')f.p.settings.cloudFallbackSubmissions.push({});
    if(mode==='current')v.bindingFingerprint=fp(tokens[2]);
    await f.run();assert.equal(f.m.recover[2],2,mode);
  }
  const error=await setup();error.m.fault=2;await error.run();error.m.fault=null;await error.run();
  assert.equal(error.m.recover[2],2);
  const paging=await setup();paging.m.queue=['a','b','c','d','e',''];await paging.run();await paging.run();
  assert.equal(paging.m.recover[2],6);
  for (const mode of ['error','unknown-format','malformed-row','partial','owner-rebind','new-intent','legacy','resumed','pull-failure']){
    const f=await setup();await f.run();
    const saved=f.p.requestJson;
    f.p.requestJson=async (route,method,body,binding,...args)=>{
      if(binding.token===tokens[0]&&mode==='pull-failure'&&route.includes('status=pending'))throw Error('offline');
      const reply=await saved(route,method,body,binding,...args);
      if(binding.token===tokens[0]&&route.endsWith('/recover')){
        if(mode==='error')throw Error('offline');
        if(mode==='unknown-format')delete reply.data.nextCursor;
        if(mode==='malformed-row')reply.data.jobs=[{}];
        if(mode==='partial')reply.data.nextCursor='x';
        if(mode==='owner-rebind')f.p.settings.bindings[0].status='needs_rebind';
        if(mode==='new-intent')f.p.settings.cloudFallbackSubmissions=[{...f.p.settings.cloudFallbackSubmissions[0],clientRequestId:'replacement'}];
        if(mode==='legacy')delete reply.data.recoveryPolicy;
      }
      return reply;
    };
    if(mode==='resumed') f.p.cloudFallbackRecoveryCursors.set(fp(tokens[0])+':fixture-device','cfb_resume');
    if(mode==='pull-failure')await f.p.syncInbox(false,{automatic:true});else await f.run();
    assert.equal(f.m.recover[2],2,mode);
  }
  for(const status of ['queued','transcribing','succeeded','no_speech']){
    const active=await setup();await active.run();
    active.p.settings.cloudFallbackJobs=[{
      jobId:'cfb_active',recordId:'active',bindingFingerprint:fp(tokens[2]),clientId:'fixture-device',
      sourceType:'douyin_url',sourceUrl:'https://www.douyin.com/video/123456789',status,deliveryKey:'key',
    }];
    const request=active.p.requestJson;
    active.p.requestJson=(path,...args)=>path.endsWith('/cfb_active')
      ? {data:active.p.settings.cloudFallbackJobs[0]}:request(path,...args);
    await active.run();assert.equal(active.m.recover[2],2,status);
  }
}
(async()=>{
  require('node:net').Socket.prototype.connect=deny;
  try {
    const scenarios=[];
    for(const [count,owner] of [[1,0],[2,0],[3,0],[3,2],[3,null]])scenarios.push(await measure(count,owner));
    const delivered=await delivery();
    await safeguards();
    console.log(JSON.stringify({baseline,scenarios,delivered,safeguards:'passed'}));
  } finally {require('node:net').Socket.prototype.connect=originalConnect;}
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
