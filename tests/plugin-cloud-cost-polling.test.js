'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),Module=require('node:module');
const original=Module._load;let Plugin;
try {Module._load=function(name,...args){if(name==='obsidian')return {Plugin:class{},PluginSettingTab:class{},Modal:class{},Setting:class{},Notice:class{}};return original.call(this,name,...args)};Plugin=require('../obsidian-plugin/wechat-inbox-sync/main');}finally{Module._load=original}
const {createCloudCostPollGate,isDormantCloudFailure,quietFailureObservation}=require('../obsidian-plugin/wechat-inbox-sync/src/cloud-cost-poll-policy');
const {getSyncLifecycleBindingFingerprint}=require('../obsidian-plugin/wechat-inbox-sync/src/sync-lifecycle-utils');
const binding={token:'FIXTURE-AAA',label:'test',enabled:true,status:'bound'};
function setup(){const p=new Plugin(),clock={now:0};p.settings=Plugin.__test.mergeSettings({token:binding.token,bindings:[binding],clientId:'fixture-client',recentSyncFailures:[{recordId:'old-failure',bindingToken:binding.token,message:'synthetic',retryCount:0}]});
 p.cloudCostPollGate=createCloudCostPollGate({clock:()=>clock.now});p.backgroundSyncActive=true;p.saveData=async()=>{};p.writeSettingsGuard=()=>{};p.getActiveBindings=p.getAutoSyncBindings=()=>[binding];
 p.syncBinding=async()=>({written:[],failed:[],skipped:[],conversionWarnings:[],completionWarnings:[],pendingReview:{}});
 p.showSyncProgress=p.clearSyncProgressNotice=()=>{};p.getConfiguredLocalAsrInstallRoot=()=>'';p.getRecentXiaohongshuCommentResults=p.getRecentXiaohongshuBrowserResults=()=>[];p.findExistingRecordNotePath=p.findRecoveredWechatArticleNotePath=async()=>'';p.findCompletedSyncReceipt=()=>null;
 let calls=0;p.requestJson=async(route,method,body)=>{calls++;return route.includes('/recover')?{success:true,data:{jobs:[],invalidatedJobIds:[],nextCursor:'',recoveryPolicy:'active-v1'}}:{success:true,data:{schemaVersion:1,records:body.recordIds.map(recordId=>({recordId,status:'failed'}))}};};
 return {p,clock,calls:()=>calls};}

test('empty recovery is checked once in a day unless manual sync wakes it',async()=>{const f=setup();for(let i=0;i<60;i++){f.clock.now=i*60000;await f.p.discoverCloudFallbackJobs(binding)}assert.equal(f.calls(),1);f.p.backgroundSyncActive=false;await f.p.discoverCloudFallbackJobs(binding);assert.equal(f.calls(),2,'manual sync is immediate')});
test('unchanged historical failures back off without clearing failure evidence',async()=>{const f=setup();for(let i=0;i<60;i++){f.clock.now=i*60000;await f.p.runSyncInboxOnce(false)}assert.equal(f.calls(),1);assert.equal(f.p.getRecentSyncFailures().length,1);f.p.backgroundSyncActive=false;await f.p.runSyncInboxOnce(false);assert.equal(f.calls(),2)});
test('durable local receipt is checked before any remote failure request',async()=>{const f=setup();f.p.findCompletedSyncReceipt=()=>({committed:true});await f.p.runSyncInboxOnce(false);assert.equal(f.calls(),0);assert.equal(f.p.getRecentSyncFailures().length,0)});
test('existing local note clears stale failure without cloud query',async()=>{const f=setup();f.p.findExistingRecordNotePath=async()=>'/synthetic/note.md';await f.p.runSyncInboxOnce(false);assert.equal(f.calls(),0);assert.equal(f.p.getRecentSyncFailures().length,0)});
test('new retry generation and client identity bypass the previous wait',async()=>{const f=setup();await f.p.runSyncInboxOnce(false);await f.p.runSyncInboxOnce(false);assert.equal(f.calls(),1);f.p.settings.recentSyncFailures[0].retryCount=1;await f.p.runSyncInboxOnce(false);assert.equal(f.calls(),2);f.p.settings.clientId='new-client';await f.p.runSyncInboxOnce(false);assert.equal(f.calls(),3)});
test('failed or malformed failure lookup never starts a quiet interval',async()=>{const f=setup();let calls=0;f.p.requestJson=async()=>{calls++;return {success:true,data:{schemaVersion:1,records:[]}}};await f.p.runSyncInboxOnce(false);await f.p.runSyncInboxOnce(false);assert.equal(calls,2);assert.equal(f.p.getRecentSyncFailures().length,1);f.p.requestJson=async()=>{calls++;throw Error('offline')};await f.p.runSyncInboxOnce(false);await f.p.runSyncInboxOnce(false);assert.equal(calls,4)});
test('pending/unknown remote status is not cached as settled failure',()=>{for(const status of ['processing','pending','synced','unknown'])assert.equal(quietFailureObservation(['r'],{success:true,data:{schemaVersion:1,records:[{recordId:'r',status}]}}),null);assert.equal(quietFailureObservation(['r'],{success:true,data:{schemaVersion:1,records:[{recordId:'foreign',status:'failed'}]}}),null)});
test('ordinary new inbox content does not wake confirmed empty fallback discovery',async()=>{const f=setup();await f.p.pollCloudFallbackJobs(binding,[]);await f.p.pollCloudFallbackJobs(binding,[]);assert.equal(f.calls(),1);await f.p.pollCloudFallbackJobs(binding,[{_id:'new-record',type:'text'}]);assert.equal(f.calls(),1)});
test('unchanged pending content does not force an empty fallback search every minute',async()=>{
 const f=setup(),records=[{_id:'old-pending',type:'text',content:'synthetic',retryCount:0}];
 for(let i=0;i<60;i++){f.clock.now=i*60000;const result=await f.p.pollCloudFallbackJobs(binding,records);assert.deepEqual(result.records,records)}
 assert.equal(f.calls(),1);f.p.backgroundSyncActive=false;await f.p.pollCloudFallbackJobs(binding,records);assert.equal(f.calls(),2);
});
test('ordinary inbox changes do not imply that a fallback job was submitted',async()=>{
 const f=setup(),record={_id:'old-pending',type:'text',content:'synthetic',retryCount:0};
 await f.p.pollCloudFallbackJobs(binding,[record]);await f.p.pollCloudFallbackJobs(binding,[{...record}]);assert.equal(f.calls(),1);
 record.retryCount++;await f.p.pollCloudFallbackJobs(binding,[record]);assert.equal(f.calls(),1);
 record.content='changed synthetic';await f.p.pollCloudFallbackJobs(binding,[record]);assert.equal(f.calls(),1);
 record.metadata={title:'changed title'};await f.p.pollCloudFallbackJobs(binding,[record]);assert.equal(f.calls(),1);
});
test('reordering unchanged inbox records does not wake empty recovery',async()=>{
 const f=setup(),a={_id:'a',type:'text'},b={_id:'b',type:'text'};
 await f.p.pollCloudFallbackJobs(binding,[a,b]);await f.p.pollCloudFallbackJobs(binding,[b,a]);assert.equal(f.calls(),1);
 await f.p.pollCloudFallbackJobs(binding,[a]);assert.equal(f.calls(),1,'ordinary content removal does not submit a fallback job');
});
test('pending submission still bypasses recovery backoff with unchanged content',async()=>{
 const f=setup(),records=[{_id:'a',type:'text'}];
 await f.p.pollCloudFallbackJobs(binding,records);f.p.settings.cloudFallbackSubmissions=[{submissionId:'synthetic'}];
 await f.p.pollCloudFallbackJobs(binding,records);assert.equal(f.calls(),2);
});
test('active cached work still polls recovery and details during an idle interval',async()=>{const f=setup();await f.p.discoverCloudFallbackJobs(binding);let calls=[];const job={jobId:'job-active',recordId:'r',sourceType:'douyin_url',sourceUrl:'https://v.douyin.com/fixture/',status:'queued',bindingFingerprint:getSyncLifecycleBindingFingerprint(binding.token),clientId:f.p.settings.clientId};f.p.settings.cloudFallbackJobs=[job];f.p.persistCloudFallbackJobs=async jobs=>{f.p.settings.cloudFallbackJobs=jobs};f.p.requestJson=async route=>{calls.push(route);return route.endsWith('/recover')?{success:true,data:{jobs:[],nextCursor:''}}:{success:true,data:job}};await f.p.pollCloudFallbackJobs(binding,[]);assert.equal(calls.length,2);assert.ok(calls[0].endsWith('/recover'));assert.ok(calls[1].endsWith('/job-active'))});
test('incomplete pagination and failed recovery cannot suppress next query',async()=>{const f=setup();let calls=0;f.p.requestJson=async()=>{calls++;return {success:true,data:{jobs:[],nextCursor:'cfb_'+String(calls).padStart(4,'0')}}};await f.p.discoverCloudFallbackJobs(binding);assert.equal(calls,5);await f.p.discoverCloudFallbackJobs(binding);assert.equal(calls,10);f.p.requestJson=async()=>{calls++;throw Error('offline')};await f.p.discoverCloudFallbackJobs(binding);await f.p.discoverCloudFallbackJobs(binding);assert.equal(calls,12)});
test('24h dormant rule never discards successful undelivered or active task',()=>{const now=Date.now(),createdAt=new Date(now-48*3600000).toISOString();assert.equal(isDormantCloudFailure({status:'failed',createdAt},now),true);for(const status of ['succeeded','no_speech','queued','transcribing','submission_unknown'])assert.equal(isDormantCloudFailure({status,createdAt},now),false);assert.equal(isDormantCloudFailure({status:'failed',retryable:true,createdAt},now),false);assert.equal(isDormantCloudFailure({status:'failed',createdAt:''},now),false)});
test('backward clock movement and independent scopes remain immediately checkable',()=>{let now=100;const gate=createCloudCostPollGate({clock:()=>now});gate.settle('a',{quiet:true});assert.equal(gate.shouldPoll('a'),false);assert.equal(gate.shouldPoll('b'),true);now=50;assert.equal(gate.shouldPoll('a'),true)});

test('unchanged invalidated historical jobs back off instead of defeating idle detection',async()=>{
 const f=setup();let calls=0;
 f.p.requestJson=async()=>{calls++;return {success:true,data:{jobs:[],invalidatedJobIds:['cfb_old'],nextCursor:''}}};
 for(let i=0;i<60;i++){f.clock.now=i*60000;await f.p.discoverCloudFallbackJobs(binding)}
 assert.equal(calls,1);f.p.backgroundSyncActive=false;await f.p.discoverCloudFallbackJobs(binding);assert.equal(calls,2);
});
test('one unknown status cannot force all stable old failures into every request',async()=>{
 const f=setup();f.p.settings.recentSyncFailures.push({recordId:'unknown-record',bindingToken:binding.token,message:'synthetic',retryCount:0});
 const counts={'old-failure':0,'unknown-record':0};
 f.p.requestJson=async(route,method,body)=>{for(const id of body.recordIds)counts[id]++;return {success:true,data:{schemaVersion:1,records:body.recordIds.map(recordId=>({recordId,status:recordId==='old-failure'?'failed':'unknown'}))}}};
 for(let i=0;i<60;i++){f.clock.now=i*60000;await f.p.runSyncInboxOnce(false)}
 assert.deepEqual(counts,{'old-failure':1,'unknown-record':60});assert.equal(f.p.getRecentSyncFailures().length,2);
});
test('historical pending error notices back off but normal sync pipeline runs every cycle',async()=>{
 const f=setup();let syncs=0,calls=0;
 const normal=f.p.syncBinding;f.p.syncBinding=async(...args)=>{syncs++;return normal(...args)};
 f.p.requestJson=async(route,method,body)=>{calls++;return {success:true,data:{schemaVersion:1,records:body.recordIds.map(recordId=>({recordId,status:'pending'}))}}};
 for(let i=0;i<60;i++){f.clock.now=i*60000;await f.p.runSyncInboxOnce(false)}
 assert.equal(calls,1);assert.equal(syncs,60);assert.equal(f.p.getRecentSyncFailures().length,1);
});
test('known active fallback failure notices remain immediately checkable',async()=>{
 const f=setup();let calls=0;
 f.p.settings.cloudFallbackJobs=[{jobId:'cfb_active',recordId:'old-failure',sourceType:'douyin_url',sourceUrl:'https://v.douyin.com/fixture/',status:'transcribing',bindingFingerprint:getSyncLifecycleBindingFingerprint(binding.token),clientId:f.p.settings.clientId}];
 f.p.requestJson=async(route,method,body)=>{calls++;return {success:true,data:{schemaVersion:1,records:body.recordIds.map(recordId=>({recordId,status:'processing'}))}}};
 for(let i=0;i<8;i++){f.clock.now=i*60000;await f.p.runSyncInboxOnce(false)}
 assert.equal(calls,8);
});
test('a changed retry generation wakes only that record and manual sync wakes all',async()=>{
 const f=setup();f.p.settings.recentSyncFailures.push({recordId:'second-old',bindingToken:binding.token,message:'synthetic',retryCount:0});let batches=[];
 f.p.requestJson=async(route,method,body)=>{batches.push(body.recordIds);return {success:true,data:{schemaVersion:1,records:body.recordIds.map(recordId=>({recordId,status:'failed'}))}}};
 await f.p.runSyncInboxOnce(false);f.p.settings.recentSyncFailures.find(x=>x.recordId==='second-old').retryCount=1;await f.p.runSyncInboxOnce(false);
 assert.deepEqual(batches[1],['second-old']);f.p.backgroundSyncActive=false;await f.p.runSyncInboxOnce(false);assert.equal(batches[2].length,2);
});

test('idle recovery and old failure checks resume at Shanghai midnight, independent of host timezone',async()=>{
 const f=setup(),base=Date.parse('2026-12-04T00:00:00+08:00');let recovery=0,failures=0;
 f.p.requestJson=async(route,method,body)=>{if(route.endsWith('/recover')){recovery++;return {success:true,data:{jobs:[],nextCursor:''}}}failures++;return {success:true,data:{schemaVersion:1,records:body.recordIds.map(recordId=>({recordId,status:'failed'}))}}};
 for(let i=0;i<144;i++){f.clock.now=base+i*600000;await f.p.pollCloudFallbackJobs(binding,[{_id:'new-'+i,type:'text'}]);await f.p.runSyncInboxOnce(false)}
 assert.equal(recovery,1);assert.equal(failures,1);assert.equal(f.p.getRecentSyncFailures().length,1);
 f.clock.now=base+86400000;await f.p.pollCloudFallbackJobs(binding,[]);await f.p.runSyncInboxOnce(false);assert.equal(recovery,2);assert.equal(failures,2);
 f.clock.now+=86400000*2+3600000;await f.p.runSyncInboxOnce(false);assert.equal(failures,3,'offline days are caught up once, never replayed');
});
test('new failure attempt and retry generation still bypass daily history wait',async()=>{
 const f=setup();await f.p.runSyncInboxOnce(false);await f.p.runSyncInboxOnce(false);assert.equal(f.calls(),1);
 f.p.settings.recentSyncFailures[0].failedAt='2026-12-04T03:01:00.000Z';await f.p.runSyncInboxOnce(false);assert.equal(f.calls(),2);
 f.p.settings.recentSyncFailures[0].retryCount++;await f.p.runSyncInboxOnce(false);assert.equal(f.calls(),3);
});
test('unrelated successful content does not wake every historical failure',async()=>{
 const f=setup();await f.p.runSyncInboxOnce(false);f.p.syncBinding=async()=>({written:[{_id:'other'}],failed:[],skipped:[],conversionWarnings:[],completionWarnings:[],pendingReview:{}});
 await f.p.runSyncInboxOnce(false);assert.equal(f.calls(),1);
});
test('a newly failing different record does not wake all old failures',async()=>{
 const f=setup();await f.p.runSyncInboxOnce(false);f.p.syncBinding=async()=>({written:[],failed:[{recordId:'new-failure',message:'synthetic'}],skipped:[],conversionWarnings:[],completionWarnings:[],pendingReview:{}});
 await f.p.runSyncInboxOnce(false);assert.equal(f.calls(),1);assert.equal(f.p.getRecentSyncFailures().length,2);
});
test('finished nonretryable fallback failures use daily discovery without deleting their evidence',async()=>{
 const f=setup();let calls=0;const job={jobId:'cfb_finished',recordId:'r',sourceType:'douyin_url',sourceUrl:'https://v.douyin.com/fixture/',status:'failed',retryable:false,deliveryKey:'fixture-key'};
 f.p.requestJson=async()=>{calls++;return {success:true,data:{jobs:[job],nextCursor:''}}};
 const first=await f.p.discoverCloudFallbackJobs(binding);assert.equal(first.jobs.length,1);
 for(let i=1;i<60;i++){f.clock.now=i*60000;await f.p.discoverCloudFallbackJobs(binding)}assert.equal(calls,1);
 f.p.backgroundSyncActive=false;await f.p.discoverCloudFallbackJobs(binding);assert.equal(calls,2);
});
test('malformed recovery rows and active or undelivered jobs never start daily quiet discovery',async()=>{
 for(const status of ['queued','transcribing','submission_unknown','succeeded','no_speech','retryable-failed','malformed']){
  const f=setup();let calls=0;const job={jobId:'cfb_fixture',recordId:'r',sourceType:'douyin_url',sourceUrl:'https://v.douyin.com/fixture/',status:status==='retryable-failed'?'failed':status,retryable:status==='retryable-failed',deliveryKey:'fixture-key'};
  f.p.requestJson=async()=>{calls++;return {success:true,data:{jobs:[status==='malformed'?{}:job],nextCursor:''}}};
  await f.p.discoverCloudFallbackJobs(binding);await f.p.discoverCloudFallbackJobs(binding);assert.equal(calls,2,status);
 }
});

