'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path=require('node:path'), os=require('node:os'), fs=require('node:fs');
const sub=path.resolve(__dirname,'../obsidian-plugin/wechat-inbox-sync/src');
const {createOperatorMediaNode}=require(path.join(sub,'operator-media-node'));
const proof=require(path.join(sub,'silence-proof'));
const env = { WECHAT_INBOX_OPERATOR_NODE_ENABLED:'1', WECHAT_INBOX_OPERATOR_NODE_ID:'fixture-node',
  WECHAT_INBOX_OPERATOR_NODE_TOKEN:'fixture-token', WECHAT_INBOX_OPERATOR_NODE_API_BASE:'https://fixture.invalid/sync' };
const verified='verified-silent-audio', weak='empty-transcript-after-success';
async function exercise(phase,evidence,{text='',handoff=false}={}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'no-speech-node-'));
  const tempPath=path.join(dir,'test.mp4');
  const download=async()=>{fs.writeFileSync(tempPath,'fixture');return tempPath;};
  const completions=[];
  let issued=false, uploads=0;
  const plugin={settings:{},getLocalAsrInstallStatus:()=>({ready:true,ffmpegPath:'fixture'}),
    isOperatorLocalAsrAvailable:()=>true,
    hydrateBilibiliTranscript:async()=>({metadata:{transcriptionStatus:text?'success':'no_speech',
      transcription:text,conversionStatus:text?'success':'no_speech',noSpeechEvidence:evidence}}),
    downloadMediaToTempFile:download,verifyOperatorControlledMediaFile:async()=>{},
    transcodeCloudFallbackMediaToMp3:async p=>({path:p,owned:false}),
    ...(handoff?{uploadWorkerMediaForJob:async()=>{uploads++;return {completion:{mediaReady:true}};},
      acquireOperatorNativePlatformContent:async()=>({tempPath:await download()})}:{}),
    runOperatorLocalTranscription:async(p,args)=>{
      if(phase==='media')assert.equal(args.originalMediaPath,tempPath);
      if(text)return text;
      throw proof.silentError(evidence);
    },
  };
  const node=createOperatorMediaNode({plugin,env,setTimer:()=>1,clearTimer(){},request:async(route,body)=>{
    if(route.endsWith('/claim')&&!issued&&(!body.phases||body.phases.includes(phase))){
      issued=true;
      return {jobs:[{jobId:'job',attemptId:'attempt',fencingVersion:1,leaseToken:'fixture',phase,backend:'local_whisper_cpp',
        sourceType:'bilibili_url',sourceUrl:'https://www.bilibili.com/video/BV1xx411c7mD',controlledMediaUrl:'https://fixture.invalid/audio.mp3'}]};
    }
    if(route.endsWith('/complete'))completions.push(body);
    return {jobs:[]};
  }});
  node.start();
  try{ await node.poll();assert.equal(issued,true);assert.equal(fs.existsSync(tempPath),false); }
  finally{await node.stop();fs.rmSync(dir,{recursive:true,force:true});}
  assert.equal(completions.length+uploads,1);
  return completions[0]||{outcome:'handoff'};
}
for(const [phase,handoff] of [['asr',false],['media',false],['media',true]]){
  test(phase+' verified no speech, handoff='+handoff,async()=>{
    const c=await exercise(phase,verified,{handoff});
    assert.equal(c.outcome,'no_speech');assert.deepEqual(c.error,proof.outcome(verified).error);
    assert.equal(c.transcription,undefined);
  });
  test(phase+' text wins, handoff='+handoff,async()=>{
    const c=await exercise(phase,verified,{handoff,text:'synthetic voice'});
    assert.equal(c.outcome,'succeeded');assert.equal(c.transcription,'synthetic voice');
  });
  test(phase+' weak exit cannot complete, handoff='+handoff,async()=>{
    const c=await exercise(phase,weak,{handoff});
    assert.ok(['failed','handoff'].includes(c.outcome));
  });
}
const {parseOperatorDoubaoState:parse,reconcileOperatorDoubaoTasks:reconcile} = require(path.join(sub,'operator-doubao-task'));
const {normalizeCloudFallbackJob:normalize}=require(path.join(sub,'cloud-fallback-job-utils'));
const explicit={status:200,headers:{'X-Api-Status-Code':'20000003'}};
test('provider proof survives normal and lost-response reconciliation; no inference from blank text', async()=>{
  const yes=parse(explicit), receipt=proof.providerProof(yes,'request');
  assert.equal(yes.providerNoSpeechCode,'20000003');
  assert.equal(receipt.error.stage,'doubao-20000003');
  assert.throws(()=>parse({...explicit,status:403}));
  assert.throws(()=>parse({...explicit,status:500}));
  assert.throws(()=>parse({...explicit,json:{result:{text:'contradiction'}}}));
  assert.deepEqual(proof.providerProof({status:'no_speech'},'request'),{});
  assert.deepEqual(proof.providerProof(parse({status:200,headers:{},json:{}}),'request'),{});
  assert.deepEqual(proof.providerProof(yes,''),{});
  let sent,clears=0;
  const task={schema:1,workerId:'worker',jobId:'job',attemptId:'attempt',fencingVersion:1,submitted:true,requestId:'request'};
  assert.equal(await reconcile({workerId:'worker',tasks:[task],query:async()=>yes,reconcile:async b=>{sent=b;},clear:async()=>clears++}),1);
  assert.equal(clears,1);
  assert.deepEqual(sent.error,receipt.error);
  assert.equal(sent.providerRequestId,'request');
  const meta={jobId:'job',recordId:'record',status:'no_speech',phase:'asr',sourceType:'bilibili_url',backend:'doubao',mediaReady:true,mediaSize:100,mediaFormat:'mp3',providerRequestId:'request',...receipt};
  assert.ok(proof.confirmedCloud(normalize(normalize(meta))));
  for(const change of [{phase:'media'},{backend:'local_whisper_cpp'},{mediaReady:false},{mediaSize:0},{mediaFormat:'mp4'},
    {providerRequestId:''},{error:{code:'NO_SPEECH'}},{transcription:'text'},{retryable:true}])
    assert.equal(proof.confirmedCloud(normalize({...meta,...change})),false);
});
test('operator media X forwards all-video proof; one missing proof cannot finish',async()=>{
  for(const complete of [true,false]){
    let issued=false;const sent=[];
    const plugin={settings:{},getLocalAsrInstallStatus:()=>({ready:true,ffmpegPath:'fixture'}),
      acquireOperatorXVideoContent:async()=>({status:'no_speech',resultKind:'no_speech',
        noSpeechEvidence:complete?'all-x-videos-verified':'',content:{markdown:'original',videoCount:2,noSpeechVideoCount:2}})};
    const node=createOperatorMediaNode({plugin,env,setTimer:()=>1,clearTimer(){},request:async(route,body)=>{
      if(route.endsWith('/claim')&&!issued){
        issued=true;return {jobs:[{jobId:'job',attemptId:'attempt',fencingVersion:1,leaseToken:'fixture',
          phase:'media',sourceType:'x_url',sourceUrl:'https://x.com/example/status/123456'}]};
      }
      if(route.endsWith('/complete'))sent.push(body);
      return {jobs:[]};
    }});
    node.start();try{await node.poll();}finally{await node.stop();}
    assert.equal(sent.length,1);
    assert.equal(sent[0].outcome,complete?'no_speech':'failed');
    if(complete) assert.equal(sent[0].error.stage,'all-x-videos-verified');
  }
});
test('operator controlled ASR forwards exact provider decision once',async()=>{
  let issued=false;const sent=[];
  const plugin={settings:{doubaoAsrApiKey:'fixture-only'},getLocalAsrInstallStatus:()=>({ready:true,ffmpegPath:'fixture'}),
    runOperatorDoubaoTranscription:async(_url,opts)=>{await opts.beforeSubmit('request');return {...parse(explicit),providerRequestId:'request'};},
    clearOperatorDoubaoTask:async()=>{}};
  const node=createOperatorMediaNode({plugin,env,setTimer:()=>1,clearTimer(){},request:async(route,body)=>{
    if(route.endsWith('/claim')&&!issued){
      issued=true;return {jobs:[{jobId:'job',attemptId:'attempt',fencingVersion:1,leaseToken:'fixture',
        phase:'asr',backend:'doubao',sourceType:'bilibili_url',controlledMediaUrl:'https://fixture.invalid/audio.mp3'}]};
    }
    if(route.endsWith('/complete'))sent.push(body);
    return {jobs:[]};
  }});
  node.start();try{await node.poll();}finally{await node.stop();}
  assert.equal(sent.length,1);
  assert.equal(sent[0].outcome,'no_speech');
  assert.equal(sent[0].error.stage,'doubao-20000003');
  assert.equal(sent[0].providerRequestId,'request');
});
